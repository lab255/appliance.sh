/** The shell's one UI definition, run natively and on the web. */

import {
  batch,
  Button,
  Column,
  computed,
  Divider,
  List,
  Dyn,
  effect,
  onCleanup,
  inspectPresses,
  onContextClick,
  Row,
  run,
  Scroll,
  sendOp,
  Show,
  signal,
  SecureInput,
  Surface,
  Text,
  TextArea,
  TextInput,
  ui,
  useWindowSize,
  type Child,
} from 'aluminium';
import { appletOf, BROWSE, INSTALLED, PLUGINS, SETTINGS, type Applet } from './applets.ts';
import type { AgentKind, AgentState } from './agents.ts';
import { floating, notesOn, pin, popover, hint } from './comments-ui.ts';
import { cataloguePage, catalogueRows, settingsPage, switcher } from './catalogue-ui.ts';
import { AGENTS_PAGE, Desk, NEW, type Details, type Live, type Sending } from './desk.ts';
import { hunks, plainly, spelled, type Edit, type Run } from './diff.ts';
import { TASK } from './feedback.ts';
import { SELF, type Host } from './host.ts';
import {
  addAction,
  addBlock,
  installedApp,
  isAddress,
  isItem,
  itemOf,
  partsOf,
  runs,
  shiftItem,
  SOURCE,
  type Action,
  type Block,
  type BlockKind,
} from './model.ts';
import {
  caption,
  checkbox,
  chip,
  dealRows,
  NARROW,
  SIDEBAR,
  commandSays,
  commandState,
  fill,
  formError,
  heading,
  hearShellEvents,
  icon,
  iconButton,
  log,
  message,
  mono,
  own,
  scroll,
  select,
  setCommands,
  setCommandState,
  setToolbar,
  stateWord,
  tells,
  title,
  type Command,
  type Rows,
  type State,
} from './parts.ts';
import { active, BUILT_IN, commandFor, type Plugin } from './plugins.ts';
import { pluginsPage } from './plugins-ui.ts';
import { guarded, remoteSettings } from './remote-ui.ts';
import { banner, empty, failed, loading, trouble, troubleSays, ways } from './states.ts';
import { colors, systemOf, target } from './tokens.ts';
import { sharesCookies, webPage } from './web-page.ts';
import { words } from './words.ts';

/** Below this width the customize panel takes the board's place. */
const BESIDE = 860;
/** Below this height there is little room between the terminal and the top of the window. */
const LOW = 750;
const GAP = 12;
const KIND_ICON: Record<BlockKind, ui.IconName> = {
  command: 'terminal',
  service: 'bolt',
  preview: 'globe',
  note: 'document',
};

export interface Platform {
  /** Shortcuts use ⌘ and ⌥, not Ctrl and Alt. */
  mac: boolean;
  /** The window has no toolbar of its own, as in a browser: draw its buttons. */
  drawToolbar?: boolean;
}

/** All that is in the window. */
function content(desk: Desk, mac: boolean, drawToolbar: boolean): Child {
  const size = useWindowSize();
  const width = computed(() => size.get().width - (size.get().width < NARROW ? 0 : SIDEBAR));
  const narrow = computed(() => size.get().width < NARROW);
  const cramped = computed(() => narrow.get() || size.get().height < LOW);
  const small = () => cramped.get();
  // Shown over the page, the sidebar closes after a choice only in
  // Aluminium apps written in Rust. A new split starts with it closed.
  const made = signal(0);
  const chosen = () => narrow.peek() && made.set(made.peek() + 1);
  const split = () =>
    ui.NavigationSplit({
      collapseBelow: NARROW,
      autosave: 'main.split',
      sidebar: sidebar(desk, () => !narrow.get(), chosen),
      content: page(desk, () => width.get(), small, mac, drawToolbar),
      grow: true,
    });
  // By key, as anything else would be updated in place and stay open.
  const both = List(() => [made.get()], split, String)
    .grow()
    .height(0)
    .minHeight(0)
    .alignSelf('stretch');
  const above = () => {
    const { notice, remote } = desk.host;
    if (!notice && !(drawToolbar && (!remote || desk.comments.get()))) return Column();
    const says = notice ? [caption(notice).wrap().grow().minWidth(0)] : [];
    if (!drawToolbar) return Row(...says).padding([12, 6]);
    // They are all for projects.
    const buttons = remote ? [] : [windowButtons(desk, mac, narrow.get())];
    // The switch is at the end of the first line, where it stays while the others come and go.
    const line = (...parts: Child[]) =>
      Row(...parts, commentSwitch(desk))
        .align('center')
        .justify('end')
        .gap(8);
    const strip = narrow.get() ? Column(line(...says), ...buttons) : line(...says, ...buttons);
    return strip.padding([12, 6]).gap(8);
  };
  // Closed, it is there again in the next window, or for the next version. Settings says it, too.
  const newer = computed(() => (desk.newer.get() === desk.newerClosed.get() ? null : desk.newer.get()));
  let heard = desk.looked.peek();
  tells(() => {
    const [is, looked, shown] = [desk.newer.get(), desk.looked.get(), newer.get()];
    const asked = looked !== heard && looked;
    heard = looked;
    if (!asked) return shown ? words.settings.newer(shown) : '';
    // What a person asked for is answered, also with what was known.
    if (asked === 'on') return words.settings.looking;
    if (asked.found === 'unknown') return words.settings.notLooked;
    return is ? words.settings.newer(is) : words.settings.newest(desk.host.release!.version);
  });
  const update = Show(
    () => desk.newerShown.get(),
    () =>
      Row(
        caption(() => words.settings.newer(newer.get() ?? ''))
          .wrap()
          .grow()
          .minWidth(0),
        Button(words.settings.openDownload)
          .controlSize('small')
          .testId('newer.open')
          .onClick(() => desk.host.newer!.openPage()),
        iconButton('close', words.close, () => desk.newerClosed.set(desk.newer.peek()), { quiet: true }).testId(
          'newer.close'
        )
      )
        .gap(8)
        .align('center')
        .padding([12, 6])
  ).shrink(0);
  // One line at a time above the page.
  const tellsHow = computed(() => desk.hint.get() && !desk.newerShown.get());
  tells(() => (tellsHow.get() ? words.comments.how : ''));
  const how = Show(
    () => tellsHow.get(),
    () =>
      Row(
        caption(words.comments.how).wrap().grow().minWidth(0),
        iconButton('close', words.close, () => desk.hint.set(false), { quiet: true }).testId('comments.how.close')
      )
        .gap(8)
        .align('center')
        .padding([12, 6])
  ).shrink(0);
  const press = () => (desk.showsApp() ? words.comments.pressOutside : words.comments.press);
  let on = false;
  tells(() => {
    if (desk.picking.get()) on = true;
    else return on ? words.comments.isOff : '';
    return desk.picks.get() ? words.comments.isOn(press()) : '';
  });
  // Where the sidebar folds away the switch is at the thumb's end instead.
  const below = Show(
    () => narrow.get(),
    () => switcher(desk, true)
  ).shrink(0);
  const strips = Dyn(() => {
    // What runs is about projects, and so is what a plugin says of it.
    const all = desk.applet.get() === 'workspace' ? desk.extensions.strips() : [];
    return all.length
      ? Column(
          Divider(),
          Row(...all)
            .gap(16)
            .align('center')
            .padding([12, 6])
        ).align('stretch')
      : Column();
  });
  return Surface(Dyn(above).shrink(0), update, how, both, strips.shrink(0), below, popover(desk, size, small, mac))
    .align('stretch')
    .grow()
    .testId('window');
}

/** Opens the window. Returns what it shows, for whoever wants to steer it. */
export function app(host: Host, { mac, drawToolbar = false }: Platform): Desk {
  const desk = new Desk(host);
  desk.shelf.picks = !drawToolbar;
  run(
    // Appliance's design system is dark only (DS v2, rule 4).
    // Both open in the middle, so apart they differ in shape: neither hides the other.
    {
      title: words.product,
      ...(host.only === 'catalogue' ? { width: 860, height: 820 } : { width: 1120, height: 760 }),
      minWidth: 380,
      minHeight: 520,
      appearance: 'dark',
    },
    () => {
      onCleanup(hearShellEvents());
      onCleanup(() => desk.close());
      commands(desk, mac, !drawToolbar);
      // In a browser there is nothing to comment on without the Workspace, and a right click is the system's own.
      effect(() => onContextClick(desk.comments.get() ? (path, at) => void desk.comment(path, at) : null));
      onCleanup(() => onContextClick(null));
      effect(() =>
        inspectPresses(desk.picks.get() ? (path) => desk.comment(path) : null, {
          // The way out and what is written in still work, and so does going to another page. The comments that
          // Settings lists are a part of the page.
          except: /^(sidebar$|window\.|newer\.|comments\.(?!resolve\.|claim\.))/,
          about: (path) => desk.pointsTo(path),
          color: colors.mark,
        })
      );
      onCleanup(() => inspectPresses(null));
      void desk.begin();
      // Another window may have the Catalogue, whose comments go to a board in this one.
      effect(() => {
        if (desk.only.get() !== 'workspace') return;
        const looking = setInterval(() => void desk.look(), 3000);
        onCleanup(() => clearInterval(looking));
      });
      const all = () => content(desk, mac, drawToolbar);
      return host.remote ? guarded(host.remote, all) : all();
    }
  );
  return desk;
}

/** What the window's toolbar and menus hold, where there are none. */
function windowButtons(desk: Desk, mac: boolean, narrow: boolean) {
  const button = (label: string | (() => string), id: string, key: string, run: () => void) =>
    Button(label)
      .controlSize('small')
      .testId(id)
      .keyEquivalent(key, mac ? { meta: true } : { control: true })
      .onClick(run);
  return Dyn(() => {
    const live = desk.current();
    if (!live || live.problem.get()) return Row();
    return Row(
      button(
        () => (desk.shellShown.get() ? words.window.hideTerminal : words.window.showTerminal),
        'window.shell',
        'j',
        () => desk.toggleShell()
      ),
      ...(narrow ? [] : [button(words.window.clearTerminal, 'window.clear', 'k', () => desk.clear())]),
      button(words.window.customize, 'window.customize', 'e', () => desk.toggleCustomize()).enabled(
        () => !desk.reviewing.get()
      ),
      Button(words.window.shutDown)
        .controlSize('small')
        .testId('window.shut-down')
        .enabled(() => live.machine.power.get() === 'running')
        .onClick(() => desk.shutDown())
    ).gap(8);
  }).shrink(0);
}

/** Comment, as it is in the toolbar and the menu of a window that has them. */
const commentSwitch = (desk: Desk) =>
  Show(
    () => desk.comments.get(),
    () =>
      Row(
        // A part of the switch, which says it and has the keyboard.
        Surface(Text(words.window.comment))
          .onClick(() => desk.commentable.peek() && desk.pick(!desk.picking.peek()))
          .focusable(false)
          .accessibilityHidden()
          .testId('window.comment.word'),
        ui.Switch({
          on: () => desk.picking.get(),
          enabled: () => desk.commentable.get(),
          controlSize: 'small',
          a11yLabel: words.window.comment,
          tooltip: words.window.commentHelp,
          testId: 'window.comment',
          onToggle: (on) => desk.pick(on),
        })
      )
        .gap(8)
        .align('center')
  ).shrink(0);

function commands(desk: Desk, mac: boolean, native: boolean): void {
  const Run = { Custom: words.product };
  const go = (applet: Applet, key: string): Command => ({
    id: applet,
    title: words[applet],
    group: 'View',
    key,
    run: () => desk.switchTo(applet),
  });
  const settings: Command = {
    id: 'settings',
    title: words.window.settingsMenu,
    group: 'File',
    icon: 'Settings',
    key: ',',
    run: () => desk.go(SETTINGS),
  };
  // Where a Mac app has it. Only the app for a Mac can be looked for.
  const look: Command = {
    id: 'look',
    title: words.settings.lookMenu,
    group: 'App',
    run: () => {
      batch(() => {
        desk.lookedFor.set(desk.lookedFor.peek() + 1);
        desk.go(SETTINGS);
      });
      void desk.lookForNewer();
    },
  };
  const plugins: Command = {
    id: 'plugins',
    title: words.window.pluginsMenu,
    group: 'File',
    run: () => desk.go(PLUGINS),
  };
  const openFile: Command = {
    id: 'open-file',
    title: words.installed.openFile,
    group: 'File',
    key: 'o',
    run: () => {
      desk.go(INSTALLED);
      desk.shelf.choose();
    },
  };
  const workspace: Command[] = [
    { id: 'new', title: words.window.newProject, group: 'File', icon: 'Add', key: 'n', run: () => desk.go(NEW) },
    {
      id: 'customize',
      title: words.window.customize,
      group: 'View',
      icon: 'Edit',
      key: 'e',
      help: words.window.customizeHelp,
      run: () => desk.toggleCustomize(),
    },
    {
      id: 'comment',
      title: words.window.comment,
      group: 'View',
      // Without an icon, as the toolbar would show that and not the word.
      key: 'a',
      shift: true,
      help: words.window.commentHelp,
      run: () => desk.pick(!desk.picking.peek()),
    },
    {
      id: 'shell',
      title: words.window.showTerminal,
      group: 'View',
      icon: 'Terminal',
      key: 'j',
      run: () => desk.toggleShell(),
    },
    {
      id: 'stop',
      title: words.window.stopCommand,
      group: Run,
      icon: 'Stop',
      key: '.',
      help: words.window.stopCommandHelp,
      run: () => desk.stop(),
    },
    { id: 'agents', title: words.window.agents, group: 'View', icon: 'User', run: () => desk.go(AGENTS_PAGE) },
    { id: 'clear', title: words.window.clearTerminal, group: Run, key: 'k', run: () => desk.clear() },
    {
      id: 'shut-down',
      title: words.window.shutDown,
      group: Run,
      icon: 'Power',
      help: words.window.shutDownHelp,
      run: () => desk.shutDown(),
    },
  ];
  // Each applet has its own menus, so that using appliances shows nothing of building them.
  const there = signal(new Set<string>());
  const shown = computed(() => `${desk.applet.get()} ${!!desk.prefs.get()?.workspace}`);
  effect(() => {
    const [applet, builds] = shown.get().split(' ');
    const both = builds === 'true' ? [go('catalogue', '1'), go('workspace', '2')] : [];
    const building = applet === 'workspace';
    const comment = workspace.filter((c) => c.id === 'comment' && desk.comments.get());
    const file = !building && native ? [openFile] : [];
    // Who only uses apps finds them in Settings.
    const more = builds === 'true' ? [settings, plugins] : [settings];
    // Says what it does, as in the web version, so it is not a command that is on or off.
    const hides = desk.shellShown.get();
    const now = workspace.map((c) => (c.id === 'shell' && hides ? { ...c, title: words.window.hideTerminal } : c));
    const own = [...(desk.host.newer ? [look] : []), ...(building ? now : comment), ...file, ...both, ...more];
    // Appliance's own shortcuts stay as they are, whatever a plugin asks for.
    const taken = new Set(own.map((c) => `${c.key}${!!c.shift}`));
    const added = (building ? desk.extensions.commands.get() : []).map((command) => {
      const key = `${command.key}${!!command.shift}`;
      if (!command.key || taken.has(key)) return { ...command, key: undefined };
      taken.add(key);
      return command;
    });
    const all = [...own, ...added];
    setCommands(all, mac);
    there.set(new Set(all.map((c) => c.id)));
  });
  const { shelf } = desk;
  const searches = computed(() => desk.place.get() === BROWSE && !!shelf.listings.get()?.length);
  effect(() => {
    if (!native) return;
    // Only what is set can be in it.
    const known = there.get();
    shelf.cleared.get();
    setToolbar(
      ['comment', 'shell', 'customize', 'shut-down'].filter((id) => known.has(id)),
      searches.get()
        ? { placeholder: words.browse.search, text: shelf.query.peek(), run: (text) => shelf.query.set(text) }
        : undefined
    );
  });
  effect(() => {
    const known = there.get();
    const state = (id: string, enabled: boolean, checked?: boolean) => {
      if (known.has(id)) setCommandState(id, enabled, checked);
    };
    const live = desk.current();
    const board = !!live && !live.problem.get();
    state('customize', board && !desk.reviewing.get(), desk.customizing.get());
    state('comment', desk.commentable.get(), desk.picking.get());
    state('shell', board);
    state('stop', live?.status.get().is === 'running');
    state('clear', board);
    state('shut-down', live?.machine.power.get() === 'running');
  });
  effect(() =>
    sendOp({ SetWindowTitle: { window: 1, title: desk.current()?.board.get().name ?? words[desk.applet.get()] } })
  );
}

/** `chosen` is told after a row was gone to. */
function sidebar(desk: Desk, wide: () => boolean, chosen: () => void) {
  const rows = computed(() => {
    const applet = desk.applet.get();
    const { items, footer } = applet === 'catalogue' ? catalogueRows(desk) : workspaceRows(desk);
    const pages = desk.extensions.pages
      .get()
      .filter((page) => page.applet === applet)
      .map(({ place, title, icon }) => ({ key: place, title, icon, section: words.window.fromPlugins }));
    return { items: [...items, ...pages].map(marked), footer };
  });
  /** With how much failed on the pages it leads to, until that was seen. What failed to start says that instead. */
  const marked = (row: Rows['items'][number]) => {
    const missed = desk.failures.unseen(row.key).length;
    return missed && row.badge !== stateWord('failed') ? { ...row, badge: words.state.failures(missed) } : row;
  };
  effect(() => desk.rows.set([...rows.get().items, ...rows.get().footer].map(({ key, title }) => ({ key, title }))));
  const list = () =>
    ui.Sidebar({
      label: () => words[desk.applet.get()],
      items: () => rows.get().items,
      footer: () => rows.get().footer,
      selected: () => desk.row(),
      onSelect: (key) => {
        if (!key) return;
        desk.choose(key);
        chosen();
      },
      // The row that is shown already, whose failure is on another page.
      onActivate: ([key]) => {
        if (!desk.failures.unseen(key).length) return;
        desk.choose(key);
        chosen();
      },
      grow: true,
    });
  return Surface(Show(wide, () => switcher(desk)).shrink(0), Dyn(() => desk.extensions.part('sidebar', list)).grow())
    .align('stretch')
    .grow()
    .testId('sidebar');
}

/** What failed to start says so until it is tried again. */
const projectState = ({ machine }: Live): State => {
  const power = machine.power.get();
  return machine.error.get() && power !== 'running' ? 'failed' : power;
};

function workspaceRows(desk: Desk): Rows {
  // A row has room for a word only, and most of them run.
  const badge = (state: State) => (state === 'running' ? undefined : stateWord(state));
  return {
    items: desk.all.get().map((live) => ({
      key: `appliance:${live.name}`,
      title: live.board.get().name,
      icon: live.name === SELF ? 'edit' : live.machine.name === live.name ? 'lock' : 'grid',
      badge: badge(projectState(live)),
      section: live.name === SELF ? words.product : words.window.projects,
    })),
    footer: [
      { key: NEW, title: words.window.newProject, icon: 'add' },
      { key: AGENTS_PAGE, title: words.window.agents, icon: 'user' },
      { key: PLUGINS, title: words.window.plugins, icon: 'attachment' },
      { key: SETTINGS, title: words.window.settings, icon: 'settings' },
    ],
  };
}

/** How high what could not be kept may be, in points: two short comments. */
const LOST = 160;

/** What did not work on this page, above all of it, so that it is in view however far the rest is scrolled. */
const failure = (desk: Desk) =>
  Dyn(() => {
    const place = desk.place.get();
    const now = desk.failures.at(place);
    const lost = desk.failures.lostAt(place);
    if (!now && !lost.length) return Column();
    const { again, instead } = now ?? {};
    // In line with what is below it.
    const side = place.startsWith('appliance:') ? 16 : 20;
    return Column(
      ...(now
        ? [
            banner('failed', {
              id: 'failure',
              title: now.title,
              message: now.why,
              actions: [
                ...(again ? [{ title: words.tryAgain, id: 'failure.again', run: again }] : []),
                ...(instead ? [{ ...instead, id: 'failure.instead' }] : []),
              ],
              said: now.said,
              close: () => desk.failures.clear(place),
            }),
          ]
        : []),
      // It may be long, and the page needs room too.
      ...(lost.length
        ? [
            Scroll(
              Column(
                ...lost.map((one, n) =>
                  banner('failed', {
                    id: `lost.${n}`,
                    title: one.title,
                    message: one.why,
                    copied: true,
                    close: () => desk.failures.letGo(place, one),
                  })
                )
              )
                .gap(8)
                .align('stretch')
            ).maxHeight(LOST),
          ]
        : [])
    )
      .gap(8)
      .padding({ left: side, top: 16, right: side, bottom: 0 })
      .align('stretch');
  });

function page(desk: Desk, width: () => number, small: () => boolean, mac: boolean, keys: boolean) {
  tells(() => {
    const why = desk.problem.get();
    const place = desk.place.peek();
    const itself = [SETTINGS, PLUGINS].includes(place) || place.startsWith('ext:');
    const shown = appletOf(place) === 'workspace' && !itself;
    return why && shown ? troubleSays(why, words.project, desk.host.packaged).join('. ') : '';
  });
  const shown = Dyn(() => {
    if (!desk.prefs.get()) return Column();
    const place = desk.place.get();
    if (place === SETTINGS) return desk.host.remote ? remoteSettings(desk.host.remote) : settingsPage(desk);
    if (place === PLUGINS) return own('plugins', pluginsPage(desk));
    if (place.startsWith('ext:')) {
      return own(
        'ext',
        desk.extensions.page(place, (why) => Column(caption(why).wrap()).padding(20))
      );
    }
    if (appletOf(place) === 'catalogue') return cataloguePage(desk, place, width, keys);
    if (!desk.loaded.get())
      return Column(loading(words.project.loading, { cancel: () => desk.stopLoading() })).padding(20);
    const problem = desk.problem.get();
    if (problem) {
      return scroll(trouble('projects.trouble', problem, words.project, () => void desk.load(), desk.host.packaged));
    }
    if (place === AGENTS_PAGE) return own('agents', agentsPage(desk));
    const live = desk.current();
    if (!live) return own('new', newAppliance(desk).grow());
    return Column(
      fill(Dyn(() => main(desk, live, width)).grow()),
      floating(desk, live, width, small, mac, keys),
      Divider(),
      toolbar(desk, live, width, mac),
      Show(
        () => desk.shellShown.get(),
        () => shell(desk, live)
      ).shrink(0)
    ).grow();
  }).grow();
  return Column(failure(desk).shrink(0), shown, hint(desk)).grow();
}

// ---------------------------------------------------------------------------
// Making and starting an appliance

function newAppliance(desk: Desk) {
  const { name, isolated } = desk.naming;
  const error = formError();
  const busy = signal(false);
  let isOpen = true;
  onCleanup(() => (isOpen = false));
  const create = async () => {
    if (busy.peek()) return;
    busy.set(true);
    const problem = await desk.create(name.peek(), isolated.peek());
    // Once it is made this page is gone mostly, and its signals with it.
    if (!isOpen) return;
    batch(() => {
      error.set(problem ?? '');
      busy.set(false);
    });
  };
  return scroll(
    Column(
      title(words.window.newProject),
      Text(words.project.about).color(colors.secondaryLabel).wrap(),
      Column(
        caption(words.project.name),
        Row(
          TextInput()
            .bind(name)
            .placeholder(words.project.nameExample)
            .accessibilityLabel(words.project.name)
            .testId('new.name')
            .onSubmit(create)
            .grow()
        )
      )
        .gap(6)
        .align('stretch'),
      Column(
        checkbox({ label: words.project.isolated, checked: isolated, testId: 'new.isolated' }),
        caption(words.project.isolatedHelp).wrap()
      )
        .gap(6)
        .align('stretch'),
      message(error, 'new.error'),
      Row(
        Button(words.project.create)
          .role('default')
          .enabled(() => !busy.get() && name.get().trim() !== '')
          .testId('new.create')
          .onClick(create)
      ),
      caption(words.project.firstTime).wrap()
    )
      .gap(16)
      .maxWidth(460)
      .align('stretch')
  );
}

function main(desk: Desk, live: Live, width: () => number): Child {
  const problem = live.problem.get();
  if (problem) {
    return scroll(
      failed({
        id: 'board.problem',
        title: words.board.problem,
        message: words.board.problemHelp,
        said: problem,
        actions: [],
      })
    );
  }
  const sending = live.sending.get();
  if (sending) return own('review', reviewSending(desk, live, sending));
  const edits = live.edits.get();
  if (edits) return own('review', reviewEdits(desk, live, edits));
  if (!desk.customizing.get()) {
    const board =
      live.machine.power.get() === 'running'
        ? desk.extensions.part('board', () => blocks(desk, live, width))
        : own('power', power(desk, live));
    const above: Child[] = [];
    const why = live.machine.error.get();
    if (why && live.machine.power.get() === 'running') {
      above.push(
        banner('failed', {
          id: 'board.failed',
          title: words.project.stopFailed(live.board.get().name),
          message: why,
          actions: [{ title: words.tryAgain, id: 'board.failed.again', run: () => desk.shutDown() }],
        })
      );
    }
    if (live.name === SELF && desk.host.self?.edited) {
      above.push(
        banner('note', {
          id: 'board.edited',
          title: words.board.edited,
          message: words.board.editedHelp,
          actions: [{ title: words.board.original, id: 'board.original', run: () => desk.restoreSelf() }],
        })
      );
    }
    if (!above.length) return board;
    return Column(
      Column(...above)
        .gap(12)
        .padding({ left: 16, top: 16, right: 16, bottom: 0 })
        .align('stretch')
        .shrink(0),
      board
    )
      .align('stretch')
      .grow();
  }
  if (width() < BESIDE) return own('customize', customize(desk, live));
  return Row(
    Column(blocks(desk, live, () => width() - 300))
      .grow()
      .width(0)
      .minWidth(0),
    Divider(),
    Column(own('customize', customize(desk, live)))
      .align('stretch')
      .width(300)
      .shrink(0)
  )
    .align('stretch')
    .grow();
}

/** An appliance that is not running: why, and how to start it. */
function power(desk: Desk, live: Live) {
  const now = live.machine.power.get();
  const error = live.machine.error.get();
  const name = live.board.get().name;
  const head = Row(
    title(name).truncation('end').minWidth(0),
    chip(() => projectState(live), name, { id: 'power.state' })
  )
    .gap(12)
    .align('center');
  const start = { id: 'power.start', run: () => void desk.start(live) };
  const forget = { title: words.project.forget, id: 'power.forget', run: () => void desk.forget(live) };
  const others = now === 'missing' ? [forget] : [];
  const moves = now === 'starting' || now === 'stopping';
  const parts = (): Child[] => {
    if (moves) {
      const starts = now === 'starting';
      return [
        Text(starts ? words.project.starting : words.project.stopping)
          .color(colors.secondaryLabel)
          .wrap(),
        loading(starts ? words.project.startingBar(name) : words.project.stoppingBar(name), {
          ...(starts ? { slow: words.project.firstTime } : {}),
        }),
      ];
    }
    if (error) {
      return [
        failed({
          id: 'power.error',
          title: words.project.startFailed(name),
          message: words.project.startFailedHelp,
          said: error,
          actions: [{ ...start, title: words.tryAgain }, ...others],
        }),
      ];
    }
    return [
      Text(now === 'missing' ? words.project.missing : words.project.stopped)
        .color(colors.secondaryLabel)
        .wrap(),
      ways([{ ...start, title: now === 'missing' ? words.project.setUp : words.project.start }, ...others]),
    ];
  };
  // What it does, or what led to the error: in the room that is left, or below the rest where that is too little.
  const size = useWindowSize();
  const low = computed(() => size.get().height < LOW);
  const progress = () => Column(log(live.machine.setup, 2000).grow()).align('stretch');
  const said = moves || !!error;
  return Column(
    Scroll(
      Column(
        Column(head, ...parts())
          .gap(12)
          .align('stretch'),
        Show(
          () => said && low.get(),
          () => progress().height(120).margin({ top: 12 })
        )
      )
        .padding({ left: 20, top: 20, right: 20, bottom: 12 })
        .align('stretch')
    ).grow(0),
    Show(
      () => said && !low.get(),
      () => progress().padding({ left: 20, top: 0, right: 20, bottom: 20 }).grow()
    )
      .grow()
      .height(0)
      .minHeight(0)
  )
    .align('stretch')
    .grow();
}

// ---------------------------------------------------------------------------
// Blocks

function blocks(desk: Desk, live: Live, width: () => number) {
  // Rebuilt when the blocks change, not when only the toolbar does.
  const shown = computed(() => JSON.stringify(live.board.get().blocks));
  const wide = computed(() => width() >= 640);
  return Dyn(() => {
    const all = JSON.parse(shown.get()) as Block[];
    if (all.length === 0) {
      return Surface(
        empty({
          id: 'board.empty',
          icon: 'grid',
          title: words.board.empty,
          message: words.board.emptyHelp,
          actions: [{ title: words.board.addCards, id: 'board.add', run: () => desk.customize(null) }],
          page: true,
          calm: () => desk.commanding.get(),
        }).grow()
      )
        .testId('board')
        .grow();
    }
    const large = all.find((block) => block.id === desk.enlarged.get());
    if (large) {
      return (
        Surface(
          Row(card(desk, live, large))
            .align('stretch')
            .grow()
        )
          // The rest of the way is under what floats over the board.
          .padding({ left: 16, top: 16, right: 16, bottom: 64 })
          .align('stretch')
          .testId('board')
          .grow()
      );
    }
    const rows: Child[] = [];
    const per = wide.get() ? 2 : 1;
    for (let i = 0; i < all.length; i += per) {
      const cards = all.slice(i, i + per).map((block) => card(desk, live, block));
      rows.push(
        Row(...cards)
          .gap(GAP)
          .align('stretch')
      );
    }
    return Surface(
      Scroll(
        Column(...rows)
          // Room at the end for what floats over it.
          .padding({ left: 16, top: 16, right: 16, bottom: 116 })
          .gap(GAP)
          .alignSelf('stretch')
          .align('stretch')
      )
        .grow()
        .height(0)
        .minHeight(0)
    )
      .testId('board')
      .align('stretch')
      .grow();
  }).grow();
}

function card(desk: Desk, live: Live, block: Block) {
  const now = live.runs.get(block.id)!;
  const { id, kind, source } = block;
  const active = () => (kind === 'preview' ? now.page.get() !== null : now.status.get().is === 'running');
  const loads = () => kind === 'preview' && now.status.get().is === 'running';
  const label = () => {
    if (loads()) return words.board.loading;
    if (kind === 'preview') return active() ? words.close : words.board.load;
    if (active()) return words.stop;
    return now.status.get().is === 'idle' ? words.board.run : words.board.runAgain;
  };
  const head: Child[] = [icon(KIND_ICON[kind]), heading(block.title).truncation('end').grow().minWidth(0)];
  head.push(pin(desk, live, `block.${id}`));
  if (runs(kind)) {
    head.push(
      chip(() => commandState(now.status.get(), kind === 'service'), block.title, {
        id: `block.${id}.status`,
        says: () => commandSays(now.status.get()),
      })
    );
  }
  if (kind === 'preview') {
    const large = () => desk.enlarged.get() === id;
    head.push(
      Show(active, () =>
        Button(() => (large() ? words.board.shrink : words.board.enlarge))
          .controlSize('small')
          .testId(`block.${id}.enlarge`)
          .onClick(() => desk.enlarged.set(large() ? null : id))
      ).shrink(0)
    );
  }
  if (kind !== 'note') {
    head.push(
      Button(label)
        .controlSize('small')
        .tooltip(source)
        .accessibilityLabel(() => words.does(label(), block.title))
        .testId(`block.${id}.run`)
        .enabled(() => !loads())
        .onClick(() => (active() ? desk.stopBlock(live, id) : desk.startBlock(live, block)))
    );
  }
  return Surface(
    Row(...head)
      .gap(8)
      .align('center'),
    body(desk, live, block)
  )
    .background(colors.groupBackground)
    .borderColor(() =>
      desk.thread.get()?.about === 'part' && partsOf(id).includes(desk.thread.get()?.part ?? '')
        ? colors.mark
        : colors.groupBorder
    )
    .borderWidth(1)
    .cornerRadius(8)
    .padding(12)
    .gap(8)
    .align('stretch')
    .grow()
    .width(0)
    .minWidth(0)
    .testId(`block.${id}`);
}

/** How high what a command says is, in its card. */
const OUTPUT = 132;

function body(desk: Desk, live: Live, { id, kind, title: name, source }: Block): Child {
  if (kind === 'note')
    return Text(source)
      .wrap()
      .selectable(() => !desk.picks.get());
  const now = live.runs.get(id)!;
  if (kind === 'preview') {
    return Dyn(() => {
      const url = now.page.get();
      if (url) {
        const size = desk.enlarged.get() === id ? { grow: true } : { height: 264 };
        const page = webPage(url, { id: `block.${id}`, name, stays: true, came: (at) => desk.came(now, at), ...size });
        const shared = !installedApp(source) && sharesCookies(url);
        return Column(
          page,
          Dyn(() => {
            const at = now.at.get();
            const server = at && now.framed.get()[at];
            const close = () => desk.framed(now, at!, null);
            return Column(
              ...(server
                ? [banner('note', { id: `block.${id}.framed`, message: words.web.framed(server), close })]
                : [])
            ).align('stretch');
          }).shrink(0),
          ...(shared ? [caption(words.web.shared).wrap().testId(`block.${id}.shared`)] : [])
        )
          .gap(8)
          .align('stretch')
          .alignSelf('stretch')
          .grow(size.grow ? 1 : 0);
      }
      const status = now.status.get();
      if (status.is === 'running') return loading(words.board.loadingPage(name));
      return status.is === 'failed'
        ? banner('failed', { id: `block.${id}.problem`, message: status.why })
        : caption(source || words.board.noAddress).truncation('middle');
    }).grow();
  }
  const started = computed(() => now.status.get().is !== 'idle');
  // The words for it, which a new status of the same command is not.
  const why = computed(() => {
    const status = now.status.get();
    return status.is === 'failed' ? status.why : '';
  });
  return Dyn(() =>
    started.get()
      ? Column(
          Column(
            ...(why.get() ? [banner('failed', { id: `block.${id}.problem`, message: why.get() })] : []),
            log(now.out, 2000).grow()
          )
            .gap(8)
            .height(OUTPUT)
            .shrink(0)
            .align('stretch'),
          // What the system lets a person select takes the press too, which is for the card while Comment is on.
          Show(
            () => desk.picks.get(),
            () => Surface().height(OUTPUT).alignSelf('stretch').testId(`block.${id}.beside`)
          )
            .margin({ top: -OUTPUT })
            .shrink(0)
        )
          .height(OUTPUT)
          .align('stretch')
      : // What Run will do, before it does: the board may be someone else's.
        (source ? mono(source) : caption(words.board.noCommand))
          .color(colors.secondaryLabel)
          .wrap()
          .lineLimit(4)
          .truncation('end')
  );
}

// ---------------------------------------------------------------------------
// The shell and the toolbar over it

/** With an ellipsis when the button asks before it runs. */
const buttonTitle = (action: Action) => `${action.title}${action.confirm ? '…' : ''}`;

function toolbar(desk: Desk, live: Live, width: () => number, mac: boolean) {
  const actions = computed(() => JSON.stringify(live.board.get().toolbar));
  const rows = computed(() => {
    const wide = (a: Action) => buttonTitle(a) + ' '.repeat(notesOn(live, `run.${a.id}`).length ? 5 : 0);
    return dealRows(live.board.get().toolbar.map(wide), width() - 24).join();
  });
  return Dyn(() => {
    const all = JSON.parse(actions.get()) as Action[];
    if (all.length === 0) {
      return Surface(caption(words.board.toolbarEmpty)).padding([12, 10]).testId('toolbar');
    }
    let nth = 0;
    const lines = rows
      .get()
      .split(',')
      .map((count) =>
        Row(
          ...all.slice(nth, nth + Number(count)).map((action) => {
            nth += 1;
            const button = Button(buttonTitle(action))
              .tooltip(action.run)
              .testId(`run.${action.id}`)
              .enabled(() => live.machine.power.get() === 'running' && live.status.get().is !== 'running')
              .onClick(() => desk.press(live, action));
            // ⌥⌘1, not ⌘1: browsers keep ⌘1 for their tabs.
            if (nth < 10) {
              button.keyEquivalent(String(nth), mac ? { meta: true, alt: true } : { control: true, alt: true });
            }
            // The ring of the button needs room. Elsewhere than on a Mac, some of the mark is clear.
            return Row(button, pin(desk, live, `run.${action.id}`))
              .gap(mac ? 6 : 4)
              .align('center');
          })
        ).gap(8)
      );
    // A mark can be pressed above and below its line, and a line is 25 high at the least.
    const room = Math.max(8, target - 25);
    return Surface(...lines)
      .padding([12, room])
      .gap(room)
      .testId('toolbar');
  }).shrink(0);
}

/** The folder the terminal is in, from the project's own. Only outside that is it a path. */
const folderName = ({ name, home, folder }: Live) => {
  const at = folder.get();
  return at === home || at.startsWith(`${home}/`) ? name + at.slice(home.length) : at;
};

function shell(desk: Desk, live: Live) {
  const on = () => live.machine.power.get() === 'running';
  const running = () => live.status.get().is === 'running';
  const state = (): State => {
    if (!on()) return 'waiting';
    return live.status.get().is === 'idle' ? 'ready' : commandState(live.status.get());
  };
  const pinnable = () => {
    const last = live.last.get();
    return !!last && !live.board.get().toolbar.some((a) => a.run === last);
  };
  const head = Row(
    caption(() => folderName(live))
      .truncation('middle')
      .grow()
      .minWidth(0)
      .testId('shell.folder'),
    pin(desk, live, 'shell'),
    chip(state, words.terminal.title, {
      id: 'shell.status',
      says: () => (['ready', 'waiting'].includes(state()) ? stateWord(state()) : commandSays(live.status.get())),
    }),
    Button(words.stop)
      .controlSize('small')
      .tooltip(words.terminal.stopHelp)
      .testId('shell.stop')
      .enabled(running)
      .onClick(() => desk.stop()),
    Button(words.terminal.pin)
      .controlSize('small')
      .tooltip(words.terminal.pinHelp)
      .testId('shell.pin')
      .enabled(pinnable)
      .onClick(() => void desk.pin())
  );
  onCleanup(() => desk.commanding.set(false));
  const input = TextInput()
    .bind(live.draft)
    .placeholder(words.terminal.type)
    .accessibilityLabel(words.terminal.command)
    .testId('shell.input')
    .enabled(on)
    .onFocus((focused) => desk.commanding.set(focused))
    .onSubmit(() => {
      if (live.status.peek().is === 'running') return;
      const command = live.draft.peek();
      live.draft.set('');
      desk.runInShell(live, command);
    });
  return Surface(
    Divider(),
    head.gap(8).align('center').padding([12, 6]),
    log(live.shell, 5000).grow(),
    Row(input.grow()).padding([12, 8])
  )
    .height(220)
    .shrink(0)
    .align('stretch')
    .testId('shell');
}

// ---------------------------------------------------------------------------
// Changes to Appliance itself

/** Lines of code in one colour, as one text. */
const code = ({ is, lines }: Run) => {
  const mark = { same: '  ', out: '− ', in: '+ ' }[is];
  return mono(lines.map((line) => mark + plainly(line)).join('\n'))
    .color({ same: colors.secondaryLabel, out: colors.danger, in: colors.success }[is])
    .wrap()
    .selectable();
};

/** Comments on Appliance itself, as the agent gets them, before they go anywhere. */
function reviewSending(desk: Desk, live: Live, sending: Sending) {
  const { use, pick, text, run } = sending;
  const kind = desk.kinds.get().find((a) => a.id === use);
  // What came with a plugin, or from another program, is not to read otherwise than it is.
  const name = plainly(kind?.name ?? use);
  const choices = desk.agents.get()?.find((a) => a.id === use)?.choices;
  const picked = plainly(choices?.find((c) => c.id === pick)?.title ?? pick);
  // Its plugin may have been turned off since.
  const goes = !kind
    ? words.agents.gone
    : kind.run
      ? words.agents.goesByPlugin(plainly(kind.from ?? name))
      : kind.company
        ? words.agents.goesTo(name, kind.company)
        : use === 'bb'
          ? words.agents.goesToBb(picked)
          : words.agents.goesToHerdr(picked);
  const lines = text.split('\n');
  const command = run ? commandFor(run, TASK) : '';
  const codes = [...lines, command].some((line) => spelled(line) !== line);
  return scroll(
    title(words.agents.askSend(name)),
    Text(words.agents.whole(name)).wrap(),
    Text(goes).wrap().testId('review.goes'),
    ...(command ? [mono(spelled(command)).wrap().selectable().testId('review.command')] : []),
    Text(desk.host.self?.use ? words.comments.mayAppliance : words.comments.readsAppliance).wrap(),
    Row(
      // Not the default: Return that is still held from the first Send is no answer to this.
      Button(words.comments.send)
        .testId('review.send')
        .enabled(() => !!kind)
        .onClick(() => void desk.send(live, sending)),
      Button(words.self.later)
        .testId('review.not-sent')
        .onClick(() => live.sending.set(null))
    ).gap(8),
    ...(codes ? [caption(words.agents.codes).wrap()] : []),
    Surface(mono(lines.map(spelled).join('\n')).wrap().selectable())
      .background(colors.groupBackground)
      .borderColor(colors.groupBorder)
      .borderWidth(1)
      .cornerRadius(8)
      .padding(12)
      .align('stretch')
      .testId('review.text'),
    // Its command, above, has that line. One outside the project gets the text itself.
    ...(kind?.inside && !kind.run ? [caption(words.agents.andLine(TASK)).wrap()] : [])
  );
}

/** Changes to Appliance itself, all of them, before any of it runs. */
function reviewEdits(desk: Desk, live: Live, edits: Edit[]) {
  const runs = !!desk.host.self?.use;
  const busy = signal(false);
  const error = formError();
  const use = async () => {
    busy.set(true);
    const problem = await desk.useEdits(live);
    // Used: this page is gone, and its signals with it.
    if (problem === null) return;
    batch(() => {
      error.set(problem);
      busy.set(false);
    });
  };
  const what = ({ before, after }: Edit) => (before === null ? 'new' : after === null ? 'removed' : 'changed');
  return scroll(
    title(words.self.title),
    Text(runs ? words.self.read : words.self.readOnly).wrap(),
    Row(
      // It ends what is running, so as in a question the way out is the default.
      ...(runs
        ? [
            Button(() => (busy.get() ? words.self.checking : words.self.use))
              .role('destructive')
              .testId('review.use')
              .enabled(() => !busy.get())
              .onClick(() => void use()),
          ]
        : []),
      Button(runs ? words.self.later : words.close)
        .role(desk.returns)
        .testId('review.later')
        .enabled(() => !busy.get())
        .onClick(() => live.edits.set(null)),
      Button(words.discard)
        .testId('review.discard')
        .enabled(() => !busy.get())
        .onClick(() => void desk.dropEdits(live))
    ).gap(8),
    message(error, 'review.error'),
    ...edits.map((edit) =>
      Surface(
        heading(words.self.file(edit.file, what(edit))),
        ...hunks(edit).flatMap(({ line, runs }) => [
          caption(words.self.line(line)),
          Column(...runs.map(code)).align('stretch'),
        ])
      )
        .background(colors.groupBackground)
        .borderColor(colors.groupBorder)
        .borderWidth(1)
        .cornerRadius(8)
        .padding(12)
        .gap(8)
        .align('stretch')
        .testId(`review.${edit.file}`)
    )
  );
}

// ---------------------------------------------------------------------------
// Agents

function agentsPage(desk: Desk) {
  return Dyn(() => {
    const states = desk.agents.get();
    return scroll(
      Column(
        Row(
          title(words.agents.title).grow(),
          Button(words.done)
            .testId('agents.done')
            .onClick(() => desk.goBack())
        ).align('center'),
        Text(words.agents.about).color(colors.secondaryLabel).wrap(),
        ...(states
          ? desk.kinds.get().map((kind) => {
              const state = states.find((s) => s.id === kind.id);
              // How a plugin's agent signs in is its own affair, inside the appliance.
              return agentCard(
                desk,
                kind,
                state ?? { id: kind.id, ready: true, detail: words.agents.from(kind.from ?? '') }
              );
            })
          : [loading(words.agents.loading, { cancel: () => desk.goBack() })]),
        Row(
          Button(words.agents.again)
            .testId('agents.check')
            .enabled(() => desk.agents.get() !== null)
            .onClick(() => {
              desk.agents.set(null);
              void desk.findAgents();
            })
        )
      )
        .gap(16)
        .maxWidth(560)
        .align('stretch')
    );
  }).grow();
}

function agentCard(desk: Desk, { id, name, about, inside, pick, run }: AgentKind, state: AgentState) {
  const adding = signal(false);
  const key = signal('');
  const error = formError();
  const save = async () => {
    const problem = await desk.connect(id, key.peek());
    // Connected: this card is gone, and its signals with it.
    if (problem) error.set(problem);
  };
  const chosen = () => desk.settings.get().use === id;
  const picks = state.choices ?? [];
  const picked = () => picks.findIndex((c) => c.id === desk.settings.get().picks[id]);
  const rows: Child[] = [
    Row(
      heading(name),
      caption(state.detail)
        .color(state.ready ? colors.success : colors.secondaryLabel)
        .wrap()
        .grow()
        .width(0)
        .minWidth(0)
        .testId(`agents.${id}.state`),
      Button(() => (chosen() ? words.chosen : words.choose))
        .controlSize('small')
        .accessibilityLabel(() => words.choice(chosen() ? words.chosen : words.choose, name))
        .enabled(() => !chosen() && (inside || state.ready))
        .testId(`agents.${id}.use`)
        .onClick(() => void desk.saveSettings({ use: id }))
    )
      .gap(8)
      .align('center'),
    caption(about).wrap(),
  ];
  if (pick && state.ready) {
    rows.push(
      Row(
        caption(pick),
        select({
          items: [words.agents.pick, ...picks.map((c) => c.title)],
          selected: () => picked() + 1,
          a11yLabel: words.agents.pickFor(pick, name),
          testId: `agents.${id}.pick`,
          grow: true,
          onSelect: (n) => {
            const { [id]: _, ...others } = desk.settings.peek().picks;
            void desk.saveSettings({ picks: n > 0 ? { ...others, [id]: picks[n - 1].id } : others });
          },
        })
      )
        .gap(8)
        .align('center')
    );
  }
  if (run) rows.push(caption(words.agents.runs(plainly(run))).wrap());
  else if (inside && state.ready) {
    rows.push(
      Row(
        Button(words.agents.removeKey)
          .controlSize('small')
          .testId(`agents.${id}.remove`)
          .onClick(() => desk.disconnect(id))
      )
    );
  } else if (inside) {
    rows.push(
      Dyn(() =>
        adding.get()
          ? Column(
              Row(
                SecureInput()
                  .bind(key)
                  .placeholder(words.agents.key)
                  .accessibilityLabel(words.agents.keyFor(name))
                  .testId(`agents.${id}.key`)
                  .onSubmit(save)
                  .autofocus()
                  .grow(),
                Button(words.save)
                  .role('default')
                  .enabled(() => key.get().trim() !== '')
                  .testId(`agents.${id}.save`)
                  .onClick(save)
              )
                .gap(8)
                .align('center'),
              message(error, `agents.${id}.error`),
              caption(words.agents.keyHelp).wrap()
            )
              .gap(8)
              .align('stretch')
          : Row(
              Button(words.agents.addKey)
                .controlSize('small')
                .testId(`agents.${id}.add`)
                .onClick(() => adding.set(true))
            )
      )
    );
    if (id === 'claude-code') {
      rows.push(caption(words.agents.account).wrap());
    }
  }
  return Surface(...rows)
    .background(colors.groupBackground)
    .borderColor(() => (chosen() ? colors.mark : colors.groupBorder))
    .borderWidth(1)
    .cornerRadius(8)
    .padding(14)
    .gap(8)
    .align('stretch')
    .testId(`agents.${id}`);
}

// ---------------------------------------------------------------------------
// Customize

function customize(desk: Desk, live: Live) {
  return Dyn(() => {
    const details = desk.details.get();
    if (details) return scroll(editor(desk, live, details));
    const board = live.board.get();
    const add = async (change: (id: (made: string) => void) => Parameters<Desk['edit']>[0], open: boolean) => {
      let made = '';
      if (
        (await desk.edit(
          change((id) => (made = id)),
          live
        )) &&
        open &&
        // The person may be at another one by now.
        desk.current() === live &&
        desk.customizing.peek() &&
        desk.details.peek() === null
      )
        desk.edits(made);
    };
    // What is added is a copy: the board does not need the plugin after that.
    const offer = (title: string, does: string, picture: ui.IconName, id: string, onAdd: () => void) =>
      Row(
        icon(picture),
        Column(Text(plainly(title)).truncation('end'), caption(plainly(does)).truncation('end'))
          .grow()
          .minWidth(0),
        Button(words.customize.add)
          .controlSize('small')
          .accessibilityLabel(words.does(words.customize.add, title))
          .testId(id)
          .onClick(onAdd)
      )
        .gap(8)
        .align('center');
    const offers = (name: string, plugin: Plugin) => {
      const id = (rest: string) => (plugin === BUILT_IN ? `add.${rest}` : `add.${plugin.id}.${rest}`);
      return Column(
        heading(name),
        ...plugin.buttons.map((a, n) =>
          offer(a.title, a.hint ?? a.run, 'play', id(`button-${n}`), () =>
            add((made) => (b) => made(addAction(b, a.title, a.run, a.confirm)), false)
          )
        ),
        ...plugin.blocks.map((t, n) =>
          offer(t.title, t.hint ?? t.source, KIND_ICON[t.kind], id(plugin === BUILT_IN ? t.kind : `block-${n}`), () =>
            // Without a command, an address or a text it does nothing yet: ask for it at once.
            add((made) => (b) => made(addBlock(b, t.title, t.kind, t.source)), !t.source)
          )
        )
      )
        .gap(8)
        .align('stretch');
    };
    return scroll(
      Row(
        title(words.customize.title).grow(),
        Button(words.done)
          .testId('customize.done')
          .onClick(() => desk.customizing.set(false))
      ).align('center'),
      items(
        desk,
        live,
        words.customize.toolbar,
        board.toolbar.map((a) => ({ ...a, icon: 'terminal' }))
      ),
      Row(
        Button(words.customize.addButton)
          .testId('customize.add-button')
          .onClick(() => void add((made) => (b) => made(addAction(b, words.customize.newButton, '')), true))
      ),
      items(
        desk,
        live,
        words.customize.cards,
        board.blocks.map((b) => ({ ...b, icon: KIND_ICON[b.kind] }))
      ),
      offers(words.customize.addCard, BUILT_IN),
      ...active(desk.plugins.get() ?? [])
        .filter((plugin) => plugin.buttons.length + plugin.blocks.length > 0)
        .map((plugin) => offers(words.customize.from(plainly(plugin.name)), plugin))
    );
  }).grow();
}

/** Rows to open, reorder and remove what the board has. */
function items(desk: Desk, live: Live, name: string, all: { id: string; title: string; icon: ui.IconName }[]) {
  const small = (label: string, what: string, id: string, item: { id: string; title: string }) =>
    Button(label)
      .controlSize('small')
      .buttonStyle('plain')
      .accessibilityLabel(words.does(what, item.title))
      .tooltip(what)
      .testId(`item.${item.id}.${id}`);
  return Column(
    heading(name),
    ...(all.length ? [] : [caption(words.customize.nothing)]),
    ...all.map((item, n) =>
      Row(
        icon(item.icon),
        Text(item.title).truncation('end').grow().minWidth(0).margin([8, 2]),
        small(words.customize.edit, words.customize.edit, 'edit', item).onClick(() => desk.edits(item.id)),
        small('↑', words.customize.up, 'move-up', item)
          .enabled(() => n > 0)
          .onClick(() => void desk.edit((b) => shiftItem(b, item.id, -1), live)),
        small('↓', words.customize.down, 'move-down', item)
          .enabled(() => n + 1 < all.length)
          .onClick(() => void desk.edit((b) => shiftItem(b, item.id, 1), live)),
        small('✕', words.remove, 'remove', item).onClick(() => void desk.remove(item.id, item.title))
      ).align('center')
    )
  )
    .gap(4)
    .align('stretch');
}

/** The details of one button or block, saved together. */
function editor(desk: Desk, live: Live, details: Details) {
  const { title: name, source, confirm } = details;
  const action = 'run' in details.shown;
  const field = 'run' in details.shown ? 'run' : SOURCE[details.shown.kind];
  const label = words.customize[field];
  const error = formError();
  const typed = () => JSON.stringify([name.peek(), source.peek(), confirm.peek()]);
  const save = async () => {
    const before = typed();
    const [text, value] = [name.peek().trim(), field === 'text' ? source.peek() : source.peek().trim()];
    const asks = confirm.peek();
    if (!text) return error.set(words.customize.needsTitle);
    if (field === 'run' && !value) return error.set(words.customize.needsCommand);
    if (field === 'url' && !isAddress(value)) return error.set(words.customize.needsAddress);
    let next = details.shown;
    const saved = await desk.edit((b) => {
      if (!isItem(b, details.shown)) throw new Error(words.window.changed);
      const its = action ? { run: value, confirm: asks || undefined } : { source: value };
      next = structuredClone(Object.assign(itemOf(b, details.shown.id)!, { title: text }, its));
    }, live);
    if (!saved) return;
    details.shown = next;
    // Another one may be open by now, and more may have been typed in this one.
    if (desk.details.peek() === details && typed() === before) desk.details.set(null);
  };
  const labelled = (what: string, control: Child) => Column(caption(what), control).gap(6).align('stretch');
  return Column(
    title(action ? words.customize.editButton : words.customize.editCard),
    labelled(
      words.customize.name,
      Row(TextInput().bind(name).accessibilityLabel(words.customize.name).testId('edit.title').grow())
    ),
    labelled(
      label,
      field === 'text'
        ? Row(TextArea().bind(source).accessibilityLabel(label).testId('edit.source').height(120).grow())
        : Row(TextInput().bind(source).accessibilityLabel(label).testId('edit.source').onSubmit(save).grow())
    ),
    ...(action ? [checkbox({ label: words.customize.ask, checked: confirm, testId: 'edit.confirm' })] : []),
    ...(field === 'url' ? [caption(words.customize.addressHelp).wrap()] : []),
    // Of the system's own web view, at the address that projects have there: see desktop-pages.ts.
    ...(field === 'url' && systemOf(navigator.platform) === 'mac'
      ? [caption(words.customize.cookiesHelp).wrap().testId('edit.cookies')]
      : []),
    message(error, 'edit.error'),
    Row(
      Button(words.save).role(desk.returns).testId('edit.save').onClick(save),
      Button(words.cancel)
        .role(desk.cancels)
        .testId('edit.cancel')
        .onClick(() => desk.details.set(null))
    ).gap(8)
  )
    .gap(14)
    .align('stretch');
}
