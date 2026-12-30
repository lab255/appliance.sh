import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DesktopHost } from '../src/desktop-host.ts';
import type { Status } from '../src/host.ts';
import { addAction, newBoard, type Board } from '../src/model.ts';
import { failsOn } from './known.ts';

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
/** What Linux says of a process. */
const about = (pid: number) => readFileSync(`/proc/${pid}/status`, 'utf8');
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    // One that has ended, but that its new parent has not collected, still answers.
    return process.platform !== 'linux' || !/^State:\tZ/m.test(about(pid));
  } catch (error) {
    // No such process. Anything else says nothing of whether it runs.
    if (['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
};
/** Past the instant between two commands, when a terminal loses Control-C. */
const settled = () => new Promise((r) => setTimeout(r, 150));

/** What is stopped here ends by itself after this many seconds, and then says so. */
const LONG = 12;
/** It was stopped, long before its own end. */
async function stopped(out: ReturnType<typeof sink>): Promise<void> {
  let timer: NodeJS.Timeout;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), (LONG * 1000) / 2)));
  const status = await Promise.race([out.ended, late]);
  clearTimeout(timer!);
  if (!status) {
    // Leave nothing for the next test to run into.
    const actual = { status: await out.ended, text: plainly(out.text) };
    throw new assert.AssertionError({ message: `it ended too late: ${JSON.stringify(actual)}`, actual });
  }
  assert.deepEqual(status, { is: 'done', code: -1 });
}
/** Without what differs from run to run, and from one bash to another. */
const plainly = (text: string) =>
  text.replace(/^pid \d+$/m, 'pid').replace(/^bash: .*: command not found$/m, 'bash: command not found');
/** Stopping does nothing on Windows: what runs goes on to its own end, having said `text` in all. */
const ranOn = (text: string) => ({
  win32: {
    why: 'On Windows the shell is over pipes, with no terminal to make an interrupt of Control-C. Going by the code, wsl.exe has none either: src/session.ts',
    error: { actual: { status: { is: 'done', code: -1 }, text } },
  },
});
/** Only then does the shell read what was typed to end it: control characters, which it takes for a command, and `exit`. */
const LEFT = 'bash: command not found\nexit\n\nThe terminal session ended. The next command starts a new one.\n';

before(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'appliance-shell-')));
  process.env.HOME = process.env.USERPROFILE = home;
  host = new DesktopHost({ cli, home });
  await host.change('shop', () => isolated('Corner Shop'));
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
  'stop interrupts a command and keeps the shell',
  failsOn(ranOn('begun\nover\n'), async () => {
    await shell('KEPT=yes');
    const slow = sink();
    host.shell('shop', `echo begun; sleep ${LONG}; echo over`, slow);
    await until(() => slow.text.includes('begun'));
    await settled();
    host.interrupt('shop');
    await stopped(slow);
    assert.equal((await shell('echo $KEPT')).text, 'yes\n');
  })
);

test(
  'stop again ends a command that ignores it, and the shell',
  failsOn(ranOn(`begun\nover\n${LEFT}`), async () => {
    // Where the first stop did nothing, its Control-C still waits, and spoils one command.
    await shell('true');
    assert.deepEqual(await shell('KEPT=yes'), { status: { is: 'done', code: 0 }, text: '' });
    const stubborn = sink();
    host.shell('shop', `bash -c 'trap "" INT; echo begun; sleep ${LONG}; echo over'`, stubborn);
    await until(() => stubborn.text.includes('begun'));
    await settled();
    host.interrupt('shop');
    host.interrupt('shop');
    await stopped(stubborn);
    assert.equal((await shell('echo "[$KEPT]"')).text, '[]\n', 'a new shell');
  })
);

test('blocks run beside the shell', async () => {
  const [server, check] = [sink(), sink()];
  host.run('shop', 'server', 'echo listening; sleep 1', server);
  host.run('shop', 'check', 'echo checked; false', check);
  assert.deepEqual(await check.ended, { is: 'done', code: 1 });
  assert.equal(check.text, 'checked\n');
  assert.deepEqual(await server.ended, { is: 'done', code: 0 });
  assert.equal(server.text, 'listening\n');
});

test(
  'a block stops on its own',
  failsOn(ranOn(`listening\nover\n${LEFT}`), async () => {
    const server = sink();
    host.run('shop', 'server', `echo listening; sleep ${LONG}; echo over`, server);
    await until(() => server.text.includes('listening'));
    host.stop('shop', 'server');
    await stopped(server);
  })
);

test(
  'a stopped block leaves nothing running in the machine',
  failsOn(ranOn(`pid\nover\n${LEFT}`), async () => {
    const stubborn = sink();
    // It ignores Control-\ as well, which bash's manual says of every bash. The Mac's does not.
    const script = `trap "" INT QUIT; echo pid ${PID}; for n in {1..${LONG * 5}}; do sleep 0.2; done; echo over`;
    host.run('shop', 'stubborn', `bash -c '${script}'`, stubborn);
    await until(() => /pid \d+\n/.test(stubborn.text));
    const pid = Number(/pid (\d+)/.exec(stubborn.text)![1]);
    await settled();
    host.stop('shop', 'stubborn');
    await stopped(stubborn);
    await until(() => !running(pid)).catch((error) => {
      if (process.platform === 'linux') error.message = `still there:\n${about(pid)}`;
      throw error;
    });
  })
);

test('a change goes on what is kept, also by an edit made elsewhere', async () => {
  const board = isolated('Corner Shop');
  addAction(board, 'Test', 'npm test');
  await host.change('shop', () => board);
  assert.deepEqual(await host.list(), [{ name: 'shop', power: 'running', board }]);
  const path = join(home, '.appliance/shell/shop.json');
  const edited = (await readFile(path, 'utf8')).replace('Corner', 'Village');
  await writeFile(path, edited);
  await host.change('shop', () => null);
  assert.equal(await readFile(path, 'utf8'), edited);
  await host.change('shop', (now) => ({ ...now!, notes: [{ id: 'a', on: 'board', text: 'Hello' }] }));
  assert.deepEqual([(await host.board('shop'))?.name, (await host.board('shop'))?.notes.length], ['Village Shop', 1]);
  await writeFile(path, '{"version":9}');
  assert.match((await host.list())[0].problem ?? '', /version 9/);
  await assert.rejects(
    host.change('shop', () => board),
    /version 9/
  );
  await assert.rejects(
    host.forget('shop', () => true),
    /version 9/
  );
  await rm(path);
  await assert.rejects(
    host.change('../shop', () => board),
    /not a project’s name/
  );
  assert.equal(await host.board('shop'), null);
});

test('what is known of a machine goes by the file, also where nothing was listed', async () => {
  const other = new DesktopHost({ cli, home });
  await writeFile(join(home, '.appliance/shell/shop.json'), JSON.stringify(isolated('Corner Shop')));
  await other.change('shop', (now) => now);
  await host.change('tide', () => newBoard('Tide'));
  await other.forget('tide');
  // One that is made after that is another one.
  await host.change('tide', () => isolated('Tide'));
  await host.forget('tide');
  await rm(join(home, '.appliance/shell/shop.json'));
  await assert.rejects(
    new DesktopHost({ cli, home }).change('shop', () => isolated('Shop')),
    /already has a machine/
  );
  other.close();
});

test('windows that write at once wait for each other', async () => {
  await host.change('busy', () => newBoard('Busy'));
  // Each is a program of its own, and starts when all are there.
  const [hosts, model] = ['desktop-host', 'model'].map((name) => new URL(`../src/${name}.ts`, import.meta.url).href);
  const writes = `
    const { DesktopHost } = await import(${JSON.stringify(hosts)});
    const { addNote } = await import(${JSON.stringify(model)});
    const host = new DesktopHost({ home: ${JSON.stringify(home)} });
    console.log('is there');
    process.stdin.once('data', async () => {
      const all = Array.from({ length: 20 }, (_, n) =>
        host.change('busy', (now) => (addNote(now, 'board', process.pid + ' ' + n), now)));
      await Promise.all(all);
      process.exit();
    });`;
  const others = [0, 1, 2].map(() =>
    spawn(process.execPath, ['--input-type=module', '-e', writes], { stdio: ['pipe', 'pipe', 'inherit'] })
  );
  after(() => others.forEach((other) => other.kill('SIGKILL')));
  const ends = others.map((other) => once(other, 'exit'));
  await Promise.all(others.map((other) => once(other.stdout, 'data')));
  for (const other of others) other.stdin.write('go');
  assert.deepEqual(
    (await Promise.all(ends)).map(([code]) => code),
    [0, 0, 0]
  );
  assert.equal(new Set((await host.board('busy'))!.notes.map(({ text }) => text)).size, 60);
  assert.equal(await host.forget('busy', ({ notes }) => notes.length < 60), false);
  assert.equal(await host.forget('busy', ({ notes }) => notes.length === 60), true);
});

test('nothing is written while another program has the lock, and all is once that is gone', async () => {
  const folder = join(home, '.appliance/shell');
  const has = `const lock = new (require('node:sqlite').DatabaseSync)('boards.lock');
    lock.exec('BEGIN EXCLUSIVE'); console.log('has it');
    process.stdin.resume().on('end', () => lock.close());`;
  const other = spawn(process.execPath, ['-e', has], { cwd: folder, stdio: ['pipe', 'pipe', 'inherit'] });
  // It also ends when this program does, as nothing holds its input then.
  after(() => other.kill('SIGKILL'));
  await once(other.stdout, 'data');
  // However long it has it: it may only be slow.
  const makes = () => host.change('held', () => newBoard('Held'));
  await assert.rejects(makes(), /another window of Appliance is still saving/);
  assert.equal(await host.board('held'), null);
  const waits = makes();
  // It ends without a word.
  other.kill('SIGKILL');
  await waits;
  assert.equal((await host.board('held'))!.name, 'Held');
  // Without a lock nothing is written either.
  const lock = join(folder, 'boards.lock');
  await rm(lock);
  await mkdir(lock);
  await assert.rejects(host.change('held', () => newBoard('Other')));
  await assert.rejects(host.forget('held'));
  assert.equal((await host.board('held'))!.name, 'Held');
  await rm(lock, { recursive: true });
  await host.forget('held');
});

test('appliances share a machine unless their policy says otherwise', async () => {
  await host.change('notes', () => newBoard('Notes'));
  await host.change('clock', () => newBoard('Clock'));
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
  await assert.rejects(
    host.change('clock', () => isolated('Clock')),
    /cannot move/
  );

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
  await host.change('broken', () => isolated('Broken'));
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
  await bare.change('other', () => isolated('Other'));
  bare.shell('other', 'echo no', none);
  assert.match(JSON.stringify(await none.ended), /not found on this computer/);
  await assert.rejects(bare.list(), /not found on this computer/);
});
