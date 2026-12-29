/** The Plugins page: what was added, who draws what, and adding more after reading it. */

import {
  batch,
  Button,
  Checkbox,
  Column,
  Dyn,
  Row,
  Select,
  signal,
  Surface,
  Text,
  TextArea,
  TextInput,
  type Child,
  type Signal,
} from 'aluminium';
import type { Desk } from './desk.ts';
import { plainly } from './diff.ts';
import { caption, heading, message, mono, scroll, title } from './parts.ts';
import {
  contents,
  parsePlugin,
  PARTS,
  pluginFrom,
  pluginJson,
  summary,
  type Installed,
  type Part,
  type Plugin,
} from './plugins.ts';
import { starter } from './sample-plugin.ts';
import { slug } from './model.ts';
import { colors } from './tokens.ts';

const card = (...children: Child[]) =>
  Surface(...children)
    .background(colors.groupBackground)
    .borderColor(colors.groupBorder)
    .borderWidth(1)
    .cornerRadius(8)
    .padding(14)
    .gap(8)
    .align('stretch');

/** All of it as it is, with nothing hidden in it. */
const whole = (plugin: Plugin) =>
  Column(
    ...contents(plugin).map((line) => caption(plainly(line)).color(colors.label).wrap().selectable()),
    ...(plugin.code === undefined
      ? []
      : [caption('main.ts'), mono(plugin.code.split('\n').map(plainly).join('\n')).wrap().selectable()])
  )
    .gap(6)
    .align('stretch');

export function pluginsPage(desk: Desk): Child {
  // Here, so that they stay while the list below changes.
  const draft = signal('');
  const name = signal('');
  const folder = signal('');
  const reading = signal<Plugin | null>(null);
  const error = signal('');
  const read = async (from: () => Plugin | Promise<Plugin>) => {
    try {
      const plugin = await from();
      batch(() => {
        error.set('');
        reading.set(plugin);
      });
    } catch (problem) {
      error.set(`This can’t be added: ${(problem as Error).message}`);
    }
  };
  const edit = (plugin: Plugin) =>
    batch(() => {
      error.set('');
      reading.set(null);
      draft.set(pluginJson(plugin));
    });
  return scroll(
    Column(
      Row(
        title('Plugins').grow(),
        Button('Done')
          .testId('plugins.done')
          .onClick(() => desk.goBack())
      ).align('center'),
      Text(
        desk.host.plugins.code
          ? 'Change Appliance itself: add pages, commands and a status line, or replace the sidebar and boards.'
          : 'Add buttons and cards for your projects, and agents.'
      )
        .color(colors.secondaryLabel)
        .wrap(),
      ...(desk.host.plugins.plain
        ? [caption('Appliance was opened without plugins, so none of their code is running.').wrap()]
        : []),
      Dyn(() => {
        const all = desk.plugins.get();
        if (!all) return caption('Looking for your plugins…');
        if (!all.length) return caption('You have no plugins yet.');
        return Column(...all.map((each) => pluginCard(desk, each, edit)))
          .gap(12)
          .align('stretch');
      }),
      Dyn(() => parts(desk)),
      Dyn(() => {
        const plugin = reading.get();
        const done = () => batch(() => [draft, name, folder].forEach((each) => each.set('')));
        return plugin ? review(desk, plugin, reading, done) : adding(desk, { draft, name, folder, error }, read, edit);
      })
    )
      .gap(16)
      .maxWidth(560)
      .align('stretch')
  );
}

/** Who draws what, where a plugin could. */
function parts(desk: Desk): Child {
  const { extensions } = desk;
  const rows = (Object.keys(PARTS) as Part[]).flatMap((part) => {
    const able = extensions.able(part);
    if (!able.length) return [];
    const at = able.findIndex((p) => p.id === extensions.drawer(part)?.id);
    return [
      Row(
        Text(PARTS[part]).grow(),
        Select(['Appliance', ...able.map((p) => p.name)])
          .selected(() => at + 1)
          .accessibilityLabel(`Who draws: ${PARTS[part]}`)
          .testId(`plugins.part.${part}`)
          .onSelect((n) => void desk.pickPart(part, n ? able[n - 1].id : ''))
      )
        .gap(8)
        .align('center'),
    ];
  });
  return rows.length ? card(heading('Who Draws What'), ...rows) : Column();
}

function pluginCard(desk: Desk, { id, on, plugin, problem }: Installed, edit: (plugin: Plugin) => void) {
  const using = signal(on);
  const open = signal(false);
  const name = plugin?.name ?? id;
  const where = desk.host.plugins.where?.(id);
  const small = (label: string, run: () => void) =>
    Button(label)
      .controlSize('small')
      .accessibilityLabel(`${label} ${name}`)
      .testId(`plugins.${id}.${label.toLowerCase()}`)
      .onClick(run);
  return card(
    Row(
      heading(plainly(name)).truncation('end').grow().minWidth(0),
      ...(plugin
        ? [
            Checkbox('On')
              .bind(using)
              .accessibilityLabel(`Use ${name}`)
              .testId(`plugins.${id}.on`)
              .onToggle((now) => void desk.turnPlugin(id, now)),
          ]
        : [])
    )
      .gap(8)
      .align('center'),
    ...(plugin
      ? [...(plugin.about ? [Text(plainly(plugin.about)).wrap()] : []), caption(summary(plugin))]
      : [caption(`It can’t be used: ${problem}`).color(colors.danger).wrap()]),
    Dyn(() => {
      const why = desk.extensions.problems.get()[id];
      return why ? caption(plainly(why)).color(colors.danger).wrap() : Column();
    }),
    Dyn(() =>
      plugin && open.get()
        ? Column(whole(plugin), ...(where ? [caption(where).wrap().selectable()] : []))
            .gap(6)
            .align('stretch')
        : Column()
    ),
    Row(
      ...(plugin
        ? [
            Button(() => (open.get() ? 'Hide Contents' : 'Show Contents'))
              .controlSize('small')
              .accessibilityLabel(() => `${open.get() ? 'Hide' : 'Show'} contents of ${name}`)
              .testId(`plugins.${id}.contents`)
              .onClick(() => open.set(!open.peek())),
            plugin.code === undefined
              ? small('Edit', () => edit(plugin))
              : small('Reload', () => void desk.findPlugins(id)),
          ]
        : []),
      small('Remove', () => desk.removePlugin(id, name))
    ).gap(8)
  ).testId(`plugins.${id}`);
}

type Read = (from: () => Plugin | Promise<Plugin>) => Promise<void>;
type Fields = Record<'draft' | 'name' | 'folder' | 'error', Signal<string>>;

function adding(desk: Desk, { draft, name, folder, error }: Fields, read: Read, edit: (plugin: Plugin) => void) {
  const { plugins } = desk.host;
  const boards = desk.prefs.get()?.workspace
    ? desk.all.get().filter((live) => {
        const { toolbar, blocks } = live.board.get();
        return !live.problem.get() && toolbar.length + blocks.length > 0;
      })
    : [];
  const make = (): Plugin => {
    const title = name.peek().trim();
    const id = slug(title);
    if (!id) throw new Error('give it a name with some letters or numbers');
    if (desk.plugins.peek()?.some((each) => each.id === id)) throw new Error(`there is a plugin “${id}” already`);
    return { id, name: title, about: '', buttons: [], blocks: [], agents: [], code: starter(title) };
  };
  const line = (
    label: string,
    field: Signal<string>,
    hint: string,
    action: string,
    from: () => Plugin | Promise<Plugin>
  ) =>
    Row(
      TextInput()
        .bind(field)
        .placeholder(hint)
        .accessibilityLabel(label)
        .testId(`plugins.${slug(label)}`)
        .onSubmit(() => void read(from))
        .grow(),
      Button(action)
        .testId(`plugins.${slug(label)}.go`)
        .enabled(() => field.get().trim() !== '')
        .onClick(() => void read(from))
    )
      .gap(8)
      .align('center');
  return card(
    heading('Add a Plugin'),
    message(error, 'plugins.error'),
    ...(plugins.code
      ? [
          caption('Make your own. It starts with a page, a status line and a command, for you to change.').wrap(),
          line('New plugin', name, 'Its name', 'Make…', make),
        ]
      : []),
    ...(plugins.open
      ? [
          caption(`${plugins.code ? 'Or add' : 'Add'} one from a folder with a plugin.json in it.`),
          line('Folder', folder, '/path/to/plugin', 'Review Folder…', () => plugins.open!(folder.peek().trim())),
        ]
      : []),
    caption(
      plugins.code
        ? 'Or paste a plugin.json. One without code only adds buttons, cards and agents.'
        : `${plugins.open ? 'Or paste' : 'Paste'} a plugin.json.`
    ).wrap(),
    ...(boards.length
      ? [
          Row(
            Select(['Start from a board…', ...boards.map((live) => live.board.peek().name)])
              .selected(() => 0)
              .accessibilityLabel('Start from a board')
              .testId('plugins.board')
              .onSelect((n) => n > 0 && edit(pluginFrom(boards[n - 1].board.peek())))
              .grow()
          ),
        ]
      : []),
    Row(TextArea().bind(draft).accessibilityLabel('Plugin').testId('plugins.text').height(120).grow()),
    Row(
      Button('Review…')
        .testId('plugins.review')
        .enabled(() => draft.get().trim() !== '')
        .onClick(() => void read(() => parsePlugin(draft.peek())))
    )
  );
}

function review(desk: Desk, plugin: Plugin, reading: Signal<Plugin | null>, done: () => void) {
  const before = desk.plugins.peek()?.some((each) => each.id === plugin.id);
  const add = async () => {
    if (!(await desk.addPlugin(plugin))) return;
    batch(() => {
      done();
      reading.set(null);
    });
  };
  const access =
    plugin.code === undefined
      ? 'Read the commands. They have full access to the project you use them in. On a shared machine, that includes the other projects there.'
      : 'Read the code. It runs as part of Appliance, with all your access to this computer. Add it only if you trust the author.';
  const again = before ? ' This takes the place of the one you have. Boards that use it stay as they are.' : '';
  return card(
    heading(`${before ? 'Replace' : 'Add'} “${plainly(plugin.name)}”?`),
    ...(plugin.about ? [Text(plainly(plugin.about)).wrap()] : []),
    caption(access + again).wrap(),
    Row(
      Button(before ? 'Replace' : 'Add')
        .role('default')
        .testId('plugins.add')
        .onClick(() => void add()),
      Button('Back')
        .testId('plugins.back')
        .onClick(() => reading.set(null))
    ).gap(8),
    whole(plugin)
  );
}
