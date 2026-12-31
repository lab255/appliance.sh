// What was chosen in Settings stays, whatever else saves at that moment, and
// whatever the file looks like.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PREFS } from '../src/applets.ts';
import { readPrefs, turnOffChanges, writePrefs } from '../src/windows.ts';

async function made(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'prefs-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.appliance'));
  return { home, file: join(home, '.appliance/shell-window.json'), lock: join(home, '.appliance/shell-window.lock') };
}
const windows = JSON.stringify(new URL('../src/windows.ts', import.meta.url).href);

test('windows that save at once all keep their change', async (t) => {
  const { home, file } = await made(t);
  // Each changes its own, to and fro, and it is there each time, whatever the others do.
  const saves = `import { readPrefs, writePrefs } from ${windows};
    const [home, name, ...values] = process.argv.slice(1).map((each, at) => (at < 2 ? each : JSON.parse(each)));
    console.log('ready');
    process.stdin.once('data', async () => {
      for (let n = 0; n < 40; n++) {
        await writePrefs({ [name]: values[n % 2] }, home);
        if (readPrefs(home)[name] !== values[n % 2]) throw new Error(name + ' is gone');
      }
      process.exit();
    });`;
  const others = [
    ['workspace', false, true],
    ['together', true, false],
    ['browser', 'off', 'on'],
  ].map(([name, ...values]) =>
    spawn(
      process.execPath,
      ['--input-type=module', '-e', saves, home, String(name), ...values.map((value) => JSON.stringify(value))],
      { stdio: ['pipe', 'pipe', 'inherit'] }
    )
  );
  t.after(() => others.forEach((other) => other.kill('SIGKILL')));
  const ends = others.map((other) => once(other, 'exit'));
  await Promise.all(others.map((other) => once(other.stdout, 'data')));
  for (const other of others) other.stdin.write('go');
  assert.deepEqual(
    (await Promise.all(ends)).map(([code]) => code),
    [0, 0, 0]
  );
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    ...{ workspace: true, together: false, changes: false },
    browser: 'on',
  });
  // Those of one window too.
  await Promise.all([writePrefs({ hinted: true }, home), writePrefs({ welcomed: true }, home)]);
  const { hinted, welcomed, browser } = readPrefs(home);
  assert.deepEqual([hinted, welcomed, browser], [true, true, 'on']);
});

test('a file that can’t be read is never saved over, and none means that nothing was chosen', async (t) => {
  const { home, file } = await made(t);
  await writePrefs({ hinted: true }, home);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { ...PREFS, hinted: true });
  for (const damaged of ['', '{"workspace": true, "toge', 'null', '[]', '"on"', '1']) {
    await writeFile(file, damaged);
    await assert.rejects(writePrefs({ together: false }, home), (error: NodeJS.ErrnoException) => {
      assert.equal(error.code, 'settings-damaged');
      assert.ok(error.message.includes(file), 'it says which file');
      return true;
    });
    assert.equal(await readFile(file, 'utf8'), damaged);
    assert.deepEqual(readPrefs(home), PREFS, 'the windows open all the same');
  }
  // Bytes that are no text would be saved as other ones.
  const noText = Buffer.concat([Buffer.from('{"changes": true, "more": "'), Buffer.of(0xff), Buffer.from('"}')]);
  // With a mark of the byte order it never could be read, so changes were off.
  const marked = Buffer.concat([Buffer.of(0xef, 0xbb, 0xbf), Buffer.from('{"changes": true}')]);
  for (const bytes of [noText, marked]) {
    await writeFile(file, bytes);
    const damaged = { code: 'settings-damaged', message: /shell-window\.json: / };
    await assert.rejects(writePrefs({ hinted: true }, home), damaged);
    await assert.rejects(turnOffChanges(home), damaged);
    assert.deepEqual(await readFile(file), bytes);
    assert.deepEqual(readPrefs(home), PREFS);
  }
  await rm(file);
  await mkdir(file);
  await assert.rejects(writePrefs({ together: false }, home), { code: 'settings-damaged' });
  await rm(file, { recursive: true });
  // Once it is put right, it is saved again.
  await writeFile(file, '{"workspace": true}');
  await writePrefs({ together: false }, home);
  assert.deepEqual(readPrefs(home), { workspace: true, together: false, changes: false });
  assert.deepEqual(await readdir(join(home, '.appliance')), ['shell-window.json', 'shell-window.lock']);
});

test(
  'nor is one that Appliance isn’t allowed to read',
  { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'there it may read all' },
  async (t) => {
    const { home, file } = await made(t);
    await writeFile(file, '{"workspace": true}');
    await chmod(file, 0);
    await assert.rejects(writePrefs({ together: false }, home), { code: 'settings-damaged' });
    await chmod(file, 0o600);
    assert.equal(await readFile(file, 'utf8'), '{"workspace": true}');
  }
);

test('nothing is saved while another window is saving, however long it takes, and all is once that is gone', async (t) => {
  const { home, file, lock } = await made(t);
  const has = `const lock = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    lock.exec('BEGIN EXCLUSIVE'); console.log('has it');
    process.stdin.resume().on('end', () => lock.close());`;
  const other = spawn(process.execPath, ['-e', has, lock], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => other.kill('SIGKILL'));
  await once(other.stdout, 'data');
  // This window goes on meanwhile.
  let went = 0;
  const goes = setInterval(() => went++, 20);
  await assert.rejects(writePrefs({ hinted: true }, home), /another window of Appliance is still saving/);
  clearInterval(goes);
  assert.ok(went > 20, `it went on ${went} times`);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const waits = writePrefs({ hinted: true }, home);
  other.kill('SIGKILL');
  await waits;
  assert.equal(readPrefs(home).hinted, true);
});
