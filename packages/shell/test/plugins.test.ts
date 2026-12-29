import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { parseSettings } from '../src/agents.ts';
import { DesktopPlugins } from '../src/desktop-plugins.ts';
import { addAction, addBlock, addNote, newBoard } from '../src/model.ts';
import {
  active,
  agentsOf,
  BUILT_IN,
  commandFor,
  contents,
  parsePlugin,
  pluginFrom,
  pluginJson,
} from '../src/plugins.ts';

const plugin = parsePlugin(
  JSON.stringify({
    version: 1,
    id: 'pg',
    name: 'Postgres',
    buttons: [{ title: 'Reset', run: 'dropdb app', confirm: true, hint: 'Start over' }],
    blocks: [{ title: 'Database', kind: 'service', run: 'postgres' }],
    agents: [{ id: 'helper', name: 'Helper', run: 'helper --do {task}' }],
  })
);

test('a plugin survives its file, and Appliance’s own blocks keep to the same rules', () => {
  assert.deepEqual(parsePlugin(pluginJson(plugin)), plugin);
  assert.deepEqual(parsePlugin(pluginJson(BUILT_IN)), BUILT_IN);
});

test('what would be misread is refused, and a later version says what to do', () => {
  const like = (change: object) => JSON.stringify({ version: 1, id: 'a', name: 'A', blocks: [], ...change });
  const button = { title: 'A', run: 'x' };
  const bad = [
    'null',
    '[]',
    'x',
    like({}),
    like({ buttons: [button], version: undefined }),
    like({ buttons: [button], id: '../a' }),
    like({ buttons: [button], name: ' ' }),
    like({ buttons: [button], install: 'rm -rf /' }),
    like({ buttons: [{ ...button, run: ' ' }] }),
    like({ buttons: [{ ...button, id: 'a' }] }),
    like({ blocks: [{ title: 'A', kind: 'preview', url: 'file:///etc/passwd' }] }),
    like({ agents: [{ id: 'a', name: 'A', run: 'helper' }] }),
    like({ agents: [1, 2].map(() => ({ id: 'a', name: 'A', run: 'helper {task}' })) }),
    like({ buttons: [{ ...button, run: 'x'.repeat(200_001) }] }),
  ];
  for (const json of bad) assert.throws(() => parsePlugin(json), json.slice(0, 200));
  assert.throws(() => parsePlugin(like({ version: 2, panels: [] })), /needs a newer Appliance/);
});

test('every command is in what is read before adding it', () => {
  assert.deepEqual(contents(plugin), [
    'Button “Reset”: dropdb app (asks first)',
    'Card “Database”: service, postgres',
    'Agent “Helper”: helper --do {task}',
  ]);
});

test('a board can be passed on, without its comments', () => {
  const board = newBoard('Corner Shop');
  addAction(board, 'Test', 'npm test');
  addBlock(board, 'Site', 'preview', 'http://localhost:3000');
  addNote(board, 'run.test', 'private');
  const made = pluginFrom(board);
  assert.deepEqual(parsePlugin(pluginJson(made)), made);
  assert.equal(made.id, 'corner-shop');
  assert.ok(!pluginJson(made).includes('private'));
});

test('an agent gets its task as one word, whatever is in it', () => {
  const task = `it's $HOME; $& "x"`;
  assert.equal(execFileSync('sh', ['-c', commandFor('printf %s {task}', task)]).toString(), task);
  assert.equal(agentsOf(plugin)[0].id, 'pg/helper');
  assert.equal(parseSettings('{"use":"pg/helper"}').use, 'pg/helper');
  assert.equal(parseSettings('{"use":"pg/../x"}').use, 'claude-code');
});

test('on disk: one that is broken leaves the others working, and off stays off', async () => {
  const home = await mkdtemp(join(tmpdir(), 'appliance-shell-plugins-'));
  try {
    const plugins = new DesktopPlugins(home);
    const folder = join(home, '.appliance/shell-plugins');
    assert.deepEqual(await plugins.list(), []);
    await plugins.save(plugin);
    const put = async (name: string, json: string) => {
      await mkdir(join(folder, name), { recursive: true });
      await writeFile(join(folder, name, 'plugin.json'), json);
    };
    await put('broken', '{');
    await put('other', pluginJson(plugin));
    const [broken, other, good] = await plugins.list();
    assert.match(broken.problem!, /^it is not JSON/);
    assert.equal(other.problem, 'its folder has to be called pg');
    assert.deepEqual(good, { id: 'pg', on: true, plugin });
    assert.deepEqual(active(await plugins.list()), [plugin]);

    await plugins.turn('pg', false);
    await plugins.savePicks({ board: 'pg' });
    await plugins.save(plugin);
    assert.deepEqual(active(await plugins.list()), []);
    assert.deepEqual(await plugins.picks(), { board: 'pg' });
    await plugins.remove('pg');
    await plugins.save(plugin);
    assert.deepEqual(active(await plugins.list()), [plugin]);
    await assert.rejects(plugins.remove('../x'));
    assert.deepEqual((await readdir(folder)).sort(), ['broken', 'other', 'pg', 'state.json']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('code runs only as it was read, and what ends Appliance is off the next time', async () => {
  const home = await mkdtemp(join(tmpdir(), 'appliance-shell-plugins-'));
  const plugins = new DesktopPlugins(home);
  try {
    const folder = join(home, '.appliance/shell-plugins');
    const coded = parsePlugin(pluginJson({ ...plugin, id: 'coded' }), 'export default (n: number) => n + 1;');
    await plugins.save(coded);
    assert.deepEqual((await plugins.list())[0].plugin, coded);
    assert.equal(((await plugins.load(coded)) as unknown as (n: number) => number)(41), 42);
    // While this process lives, its mark says nothing.
    assert.deepEqual(await plugins.suspects(), []);
    const gone = execFileSync(process.execPath, ['-p', 'process.pid']).toString().trim();
    await writeFile(join(folder, `starting.coded.${gone}`), '');
    assert.deepEqual(await plugins.suspects(), ['coded']);
    assert.deepEqual(await plugins.suspects(), []);
    const [now] = await plugins.list();
    assert.deepEqual([now.on, now.ended], [false, true]);
    // It is said until someone decides.
    await plugins.turn('coded', true);
    await plugins.turn('coded', false);
    assert.equal((await plugins.list())[0].ended, undefined);

    // Once it is closed it starts none, and leaves no mark.
    const closed = new DesktopPlugins(home);
    closed.close();
    await assert.rejects(closed.load(coded), /is closing/);
    plugins.close();
    assert.deepEqual((await readdir(folder)).sort(), ['coded', 'state.json']);

    await writeFile(join(folder, 'coded/main.ts'), 'export default 1;');
    const changed = new DesktopPlugins(home);
    await assert.rejects(changed.load(coded), /was changed just now/);
    await plugins.save({ ...plugin, id: 'coded' });
    assert.ok(!(await readdir(join(folder, 'coded'))).includes('main.ts'));
  } finally {
    plugins.close();
    await rm(home, { recursive: true, force: true });
  }
});
