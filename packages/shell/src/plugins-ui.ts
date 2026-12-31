/** The Plugins page: what was added, who draws what, and adding more after reading it. */

import {
  batch,
  Button,
  Dyn,
  Row,
  signal,
  Surface,
  Text,
  TextArea,
  TextInput,
  type Child,
  type Signal,
} from 'aluminium';
import { SETTINGS } from './applets.ts';
import type { Desk } from './desk.ts';
import { plainly } from './diff.ts';
import { caption, checkbox, Column, formError, heading, lined, message, mono, scroll, select, title } from './parts.ts';
import {
  contents,
  CODE_OFF,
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
import { empty, loading, unavailable } from './states.ts';
import { colors } from './tokens.ts';
import { words } from './words.ts';

const card = (...children: Child[]) =>
  lined(Surface(...children))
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
  const error = formError();
  const read = async (from: () => Plugin | Promise<Plugin>) => {
    try {
      const plugin = await from();
      batch(() => {
        error.set('');
        reading.set(plugin);
      });
    } catch (problem) {
      error.set(words.plugins.notAdded((problem as Error).message));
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
        title(words.window.plugins).grow(),
        Button(words.done)
          .testId('plugins.done')
          .onClick(() => desk.goBack())
      ).align('center'),
      Text(desk.host.plugins.code ? words.plugins.about : words.plugins.aboutPlain)
        .color(colors.secondaryLabel)
        .wrap(),
      ...(desk.host.plugins.plain ? [caption(words.plugins.plain).wrap()] : []),
      Dyn(() => {
        const all = desk.plugins.get();
        if (!all) return loading(words.plugins.loading, { cancel: () => desk.goBack() });
        if (!all.length) {
          return empty({
            id: 'plugins.empty',
            icon: 'attachment',
            title: words.plugins.empty,
            message: words.plugins.emptyHelp,
          });
        }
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
        select({
          items: [words.product, ...able.map((p) => p.name)],
          selected: at + 1,
          a11yLabel: words.plugins.whoLabel(PARTS[part]),
          testId: `plugins.part.${part}`,
          onSelect: (n) => void desk.pickPart(part, n ? able[n - 1].id : ''),
        })
      )
        .gap(8)
        .align('center'),
    ];
  });
  return rows.length ? card(heading(words.plugins.who), ...rows) : Column();
}

function pluginCard(desk: Desk, { id, on, plugin, problem, ended }: Installed, edit: (plugin: Plugin) => void) {
  const using = signal(on);
  const open = signal(false);
  const name = plugin?.name ?? id;
  const where = desk.host.plugins.where?.(id);
  const small = (label: string, what: string, run: () => void) =>
    Button(label)
      .controlSize('small')
      .accessibilityLabel(words.does(label, name))
      .testId(`plugins.${id}.${what}`)
      .onClick(run);
  return card(
    Row(
      heading(plainly(name)).truncation('end').grow().minWidth(0),
      ...(plugin
        ? [
            checkbox({
              label: words.plugins.on,
              checked: using,
              a11yLabel: words.plugins.use(name),
              testId: `plugins.${id}.on`,
              onToggle: (now) => void desk.turnPlugin(id, now),
            }),
          ]
        : [])
    )
      .gap(8)
      .align('center'),
    ...(plugin
      ? [...(plugin.about ? [Text(plainly(plugin.about)).wrap()] : []), caption(summary(plugin))]
      : [
          // Nothing is wrong with one that only waits for a choice in Settings.
          problem === CODE_OFF
            ? caption(words.plugins.waits).wrap()
            : caption(words.plugins.cantUse(problem ?? ''))
                .color(colors.danger)
                .wrap(),
        ]),
    ...(ended && !on ? [caption(words.plugins.ended).color(colors.danger).wrap()] : []),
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
            Button(() => (open.get() ? words.plugins.hide : words.plugins.show))
              .controlSize('small')
              .accessibilityLabel(() => words.plugins.contents(open.get(), name))
              .testId(`plugins.${id}.contents`)
              .onClick(() => open.set(!open.peek())),
            plugin.code === undefined
              ? small(words.plugins.edit, 'edit', () => edit(plugin))
              : small(words.plugins.reload, 'reload', () => void desk.findPlugins(id)),
          ]
        : []),
      small(words.remove, 'remove', () => desk.removePlugin(id, name)),
      ...(problem === CODE_OFF
        ? [
            Button(words.plugins.openSettings)
              .controlSize('small')
              .testId(`plugins.${id}.settings`)
              .onClick(() => desk.go(SETTINGS)),
          ]
        : [])
    ).gap(8)
  ).testId(`plugins.${id}`);
}

type Read = (from: () => Plugin | Promise<Plugin>) => Promise<void>;
type Fields = Record<'draft' | 'name' | 'folder', Signal<string>> & { error: ReturnType<typeof formError> };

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
    if (!id) throw new Error(words.plugins.needsName);
    if (desk.plugins.peek()?.some((each) => each.id === id)) throw new Error(words.plugins.taken(id));
    return { id, name: title, about: '', buttons: [], blocks: [], agents: [], code: starter(title) };
  };
  const line = (
    label: string,
    id: string,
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
        .testId(`plugins.${id}`)
        .onSubmit(() => void read(from))
        .grow(),
      Button(action)
        .testId(`plugins.${id}.go`)
        .enabled(() => field.get().trim() !== '')
        .onClick(() => void read(from))
    )
      .gap(8)
      .align('center');
  return card(
    heading(words.plugins.addOne),
    message(error, 'plugins.error'),
    ...(plugins.code
      ? [
          caption(words.plugins.make).wrap(),
          line(words.plugins.newName, 'new-plugin', name, words.plugins.newExample, words.plugins.doMake, make),
        ]
      : []),
    ...(plugins.open
      ? [
          caption(words.plugins.folderHelp(plugins.code)),
          line(words.plugins.folder, 'folder', folder, words.plugins.folderExample, words.plugins.reviewFolder, () =>
            plugins.open!(folder.peek().trim())
          ),
        ]
      : plugins.code
        ? [unavailable({ id: 'plugins.no-folder', message: words.plugins.noFolder })]
        : []),
    caption(plugins.code ? words.plugins.paste : words.plugins.pastePlain(!!plugins.open)).wrap(),
    ...(!plugins.code && desk.host.asksChanges ? [caption(words.plugins.codeOff).wrap()] : []),
    ...(boards.length
      ? [
          Row(
            select({
              items: [words.plugins.fromBoardPick, ...boards.map((live) => live.board.peek().name)],
              selected: 0,
              a11yLabel: words.plugins.fromBoard,
              testId: 'plugins.board',
              grow: true,
              onSelect: (n) => void (n > 0 && edit(pluginFrom(boards[n - 1].board.peek()))),
            })
          ),
        ]
      : []),
    Row(TextArea().bind(draft).accessibilityLabel(words.plugins.text).testId('plugins.text').height(120).grow()),
    Row(
      Button(words.plugins.review)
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
  const access = plugin.code === undefined ? words.plugins.access : words.plugins.accessCode;
  const again = before ? words.plugins.again : '';
  return card(
    heading(words.plugins.ask(!!before, plainly(plugin.name))),
    ...(plugin.about ? [Text(plainly(plugin.about)).wrap()] : []),
    caption(access + again).wrap(),
    Row(
      Button(before ? words.plugins.replace : words.plugins.add)
        .role('default')
        .testId('plugins.add')
        .onClick(() => void add()),
      Button(words.plugins.back)
        .testId('plugins.back')
        .onClick(() => reading.set(null))
    ).gap(8),
    whole(plugin)
  );
}
