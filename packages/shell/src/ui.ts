/** The shell's one UI definition, run natively and on the web. */

import {
  batch,
  Button,
  Checkbox,
  Column,
  Composite,
  computed,
  Divider,
  List,
  Dyn,
  effect,
  onCleanup,
  onContextClick,
  Row,
  run,
  Scroll,
  sendOp,
  Show,
  signal,
  SecureInput,
  Select,
  Surface,
  Text,
  TextArea,
  TextInput,
  useWindowSize,
  type Child,
} from 'aluminium';
import { appletOf, PLUGINS, SETTINGS, TITLES, type Applet } from './applets.ts';
import type { AgentKind, AgentState } from './agents.ts';
import { floating, notesOn, pin, popover } from './comments-ui.ts';
import { cataloguePage, catalogueRows, settingsPage, switcher } from './catalogue-ui.ts';
import { AGENTS_PAGE, Desk, NEW, type Live } from './desk.ts';
import { hunks, plainly, type Edit, type Run } from './diff.ts';
import { SELF, statusLabel, type Host, type Status } from './host.ts';
import {
  addAction,
  addBlock,
  isAddress,
  runs,
  shiftItem,
  SOURCE,
  type Action,
  type Block,
  type BlockKind,
} from './model.ts';
import {
  caption,
  fill,
  heading,
  hearShellEvents,
  icon,
  log,
  message,
  mono,
  own,
  scroll,
  setCommands,
  setCommandState,
  title,
  type Command,
} from './parts.ts';

import { active, BUILT_IN, type Plugin } from './plugins.ts';
import { pluginsPage } from './plugins-ui.ts';
import { colors } from './tokens.ts';

/** Where the sidebar folds away, and what it takes when it does not. */
const NARROW = 700;
const SIDEBAR = 240;
/** Below this width the customize panel takes the board's place. */
const BESIDE = 860;
/** Below this height there is no room for the comments between the shell and the top of the window. */
const LOW = 750;
const GAP = 12;
const KIND_ICON: Record<BlockKind, string> = {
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

/** Opens the window. Returns what it shows, for whoever wants to steer it. */
export function app(host: Host, { mac, drawToolbar = false }: Platform): Desk {
  const desk = new Desk(host);
  run(
    // Appliance's design system is dark only (DS v2, rule 4).
    // Both open in the middle, so apart they differ in shape: neither hides the other.
    {
      title: 'Appliance',
      ...(host.only === 'catalogue' ? { width: 860, height: 820 } : { width: 1120, height: 760 }),
      minWidth: 380,
      minHeight: 520,
      appearance: 'dark',
    },
    () => {
      onCleanup(hearShellEvents());
      onCleanup(() => {
        desk.extensions.close();
        host.close();
      });
      commands(desk, mac, !drawToolbar);
      // Commenting is building: without the Workspace a right click is the system's own.
      const building = computed(() => !!desk.prefs.get()?.workspace);
      effect(() => onContextClick(building.get() ? (path, at) => void desk.comment(path, at) : null));
      onCleanup(() => onContextClick(null));
      void desk.begin();
      // Another window may have the Catalogue, whose comments go to a board in this one.
      effect(() => {
        if (desk.only.get() !== 'workspace') return;
        const looking = setInterval(() => void desk.look(), 3000);
        onCleanup(() => clearInterval(looking));
      });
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
        Composite(
          'NavigationSplit',
          { collapseBelow: NARROW, autosave: 'main.split' },
          {
            sidebar: sidebar(desk, () => !narrow.get(), chosen),
            content: page(desk, () => width.get(), small, mac, drawToolbar),
          }
        ).grow();
      // By key, as anything else would be updated in place and stay open.
      const both = List(() => [made.get()], split, String)
        .grow()
        .height(0)
        .minHeight(0)
        .alignSelf('stretch');
      const above = () => {
        const parts: Child[] = host.notice ? [caption(host.notice).wrap().grow()] : [];
        if (drawToolbar) parts.push(windowButtons(desk, mac, narrow.get()));
        if (parts.length === 0) return Column();
        const strip = narrow.get()
          ? Column(...parts)
          : Row(...parts)
              .align('center')
              .justify('end');
        return strip.padding([12, 6]).gap(8);
      };
      // Where the sidebar folds away the switch is at the thumb's end instead.
      const below = Show(
        () => narrow.get(),
        () => switcher(desk, true)
      ).shrink(0);
      const strips = Dyn(() => {
        const all = desk.extensions.strips();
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
      return Surface(Dyn(above).shrink(0), both, strips.shrink(0), below, popover(desk, size, small, mac))
        .align('stretch')
        .grow()
        .testId('window');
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
        () => (desk.shellShown.get() ? 'Hide Terminal' : 'Show Terminal'),
        'window.shell',
        'j',
        () => desk.toggleShell()
      ),
      ...(narrow ? [] : [button('Clear Terminal', 'window.clear', 'k', () => desk.clear())]),
      button('Customize', 'window.customize', 'e', () => desk.toggleCustomize()),
      Button('Shut Down…')
        .controlSize('small')
        .testId('window.shut-down')
        .enabled(() => live.machine.power.get() === 'running')
        .onClick(() => desk.shutDown())
    ).gap(8);
  }).shrink(0);
}

function commands(desk: Desk, mac: boolean, native: boolean): void {
  const Run = { Custom: 'Appliance' };
  const go = (applet: Applet, key: string): Command => ({
    id: applet,
    title: TITLES[applet],
    group: 'View',
    key,
    run: () => desk.switchTo(applet),
  });
  const settings: Command = {
    id: 'settings',
    title: 'Settings…',
    group: 'File',
    icon: 'Settings',
    key: ',',
    run: () => desk.go(SETTINGS),
  };
  const plugins: Command = { id: 'plugins', title: 'Plugins…', group: 'File', run: () => desk.go(PLUGINS) };
  const workspace: Command[] = [
    { id: 'new', title: 'New Project', group: 'File', icon: 'Add', key: 'n', run: () => desk.go(NEW) },
    {
      id: 'customize',
      title: 'Customize',
      group: 'View',
      icon: 'Edit',
      key: 'e',
      help: 'Change this board’s toolbar and cards',
      run: () => desk.toggleCustomize(),
    },
    {
      id: 'comment',
      title: 'Comment',
      group: 'View',
      icon: 'Chat',
      key: 'a',
      shift: true,
      help: 'Pick something and say what should change. Or right-click it.',
      run: () => desk.pick(!desk.picking.peek()),
    },
    {
      id: 'shell',
      title: 'Show Terminal',
      group: 'View',
      icon: 'Terminal',
      key: 'j',
      run: () => desk.toggleShell(),
    },
    {
      id: 'stop',
      title: 'Stop Command',
      group: Run,
      icon: 'Stop',
      key: '.',
      help: 'Interrupt the command in the terminal. Press again to end the terminal session.',
      run: () => desk.stop(),
    },
    { id: 'agents', title: 'Agents', group: 'View', icon: 'User', run: () => desk.go(AGENTS_PAGE) },
    { id: 'clear', title: 'Clear Terminal', group: Run, key: 'k', run: () => desk.clear() },
    {
      id: 'shut-down',
      title: 'Shut Down…',
      group: Run,
      icon: 'Power',
      help: 'Shut down the machine this project is on. Files are kept.',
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
    const comment = workspace.filter((c) => c.id === 'comment' && builds === 'true');
    const own = [...(building ? workspace : comment), ...both, settings, plugins];
    // Appliance's own shortcuts stay as they are, whatever a plugin asks for.
    const taken = new Set(own.map((c) => `${c.key}${!!c.shift}`));
    const added = desk.extensions.commands.get().map((command) => {
      const key = `${command.key}${!!command.shift}`;
      if (!command.key || taken.has(key)) return { ...command, key: undefined };
      taken.add(key);
      return command;
    });
    const all = [...own, ...added];
    setCommands(all, building && native ? ['shell', 'customize', 'shut-down'] : [], mac);
    there.set(new Set(all.map((c) => c.id)));
  });
  effect(() => {
    const known = there.get();
    const state = (id: string, enabled: boolean, checked?: boolean) => {
      if (known.has(id)) setCommandState(id, enabled, checked);
    };
    const live = desk.current();
    const board = !!live && !live.problem.get();
    state('customize', board, desk.customizing.get());
    state('comment', board || !!desk.host.self, desk.picking.get());
    state('shell', board, desk.shellShown.get());
    state('stop', live?.status.get().is === 'running');
    state('clear', board);
    state('shut-down', live?.machine.power.get() === 'running');
  });
  effect(() =>
    sendOp({ SetWindowTitle: { window: 1, title: desk.current()?.board.get().name ?? TITLES[desk.applet.get()] } })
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
      .map(({ place, title, icon }) => ({ key: place, title, icon, section: 'From Plugins' }));
    return { items: [...items, ...pages], footer };
  });
  effect(() => desk.rows.set([...rows.get().items, ...rows.get().footer].map(({ key, title }) => ({ key, title }))));
  const list = () =>
    Composite('Sidebar', {
      label: () => TITLES[desk.applet.get()],
      items: () => rows.get().items,
      footer: () => rows.get().footer,
      selected: () => desk.place.get(),
    })
      .onChoose(([key]) => {
        if (!key) return;
        desk.go(key);
        chosen();
      })
      .grow();
  return Surface(Show(wide, () => switcher(desk)).shrink(0), Dyn(() => desk.extensions.part('sidebar', list)).grow())
    .align('stretch')
    .grow()
    .testId('sidebar');
}

function workspaceRows(desk: Desk) {
  const badge = {
    running: undefined,
    stopped: 'Stopped',
    missing: 'Not set up',
    starting: 'Starting',
    stopping: 'Stopping',
  };
  return {
    items: desk.all.get().map((live) => ({
      key: `appliance:${live.name}`,
      title: live.board.get().name,
      icon: live.name === SELF ? 'edit' : live.machine.name === live.name ? 'lock' : 'grid',
      badge: badge[live.machine.power.get()],
      section: live.name === SELF ? 'Appliance' : 'Projects',
    })),
    footer: [
      { key: NEW, title: 'New Project', icon: 'add' },
      { key: AGENTS_PAGE, title: 'Agents', icon: 'user' },
      { key: PLUGINS, title: 'Plugins', icon: 'attachment' },
      { key: SETTINGS, title: 'Settings', icon: 'settings' },
    ],
  };
}

function page(desk: Desk, width: () => number, small: () => boolean, mac: boolean, keys: boolean) {
  return Dyn(() => {
    if (!desk.prefs.get()) return Column();
    const place = desk.place.get();
    if (place === SETTINGS) return settingsPage(desk);
    if (place === PLUGINS) return own('plugins', pluginsPage(desk));
    if (place.startsWith('ext:')) {
      return own(
        'ext',
        desk.extensions.page(place, (why) => Column(caption(why).wrap()).padding(20))
      );
    }
    if (appletOf(place) === 'catalogue') return cataloguePage(desk, place, width);
    if (!desk.loaded.get()) return Column(caption('Looking for your projects…')).padding(20);
    const problem = desk.problem.get();
    if (problem) {
      return scroll(
        Composite('Banner', {
          severity: 'Error',
          title: 'Your projects can’t be listed',
          message: problem,
          action: 'Try Again',
        }).onInvoke(() => void desk.load())
      );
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
}

// ---------------------------------------------------------------------------
// Making and starting an appliance

function newAppliance(desk: Desk) {
  const name = signal('');
  const error = signal('');
  const busy = signal(false);
  const isolated = signal(false);
  const create = async () => {
    if (busy.peek()) return;
    busy.set(true);
    const problem = await desk.create(name.peek(), isolated.peek());
    // Made: this page is gone, and its signals with it.
    if (problem === null) return;
    batch(() => {
      error.set(problem);
      busy.set(false);
    });
  };
  return scroll(
    Column(
      title('New Project'),
      Text(
        'A place for what you’re building. Its code, tools and servers stay inside it, apart from this computer’s own files.'
      )
        .color(colors.secondaryLabel)
        .wrap(),
      Column(
        caption('Name'),
        Row(
          TextInput()
            .bind(name)
            .placeholder('Corner Shop')
            .accessibilityLabel('Name')
            .testId('new.name')
            .onSubmit(create)
            .grow()
        )
      )
        .gap(6)
        .align('stretch'),
      Column(
        Checkbox('Give it a machine of its own').bind(isolated).testId('new.isolated'),
        caption(
          'Without this it shares a machine with your other projects, and they can reach each other’s files and servers. With it they can’t, but it uses more memory and disk. This can’t be changed later.'
        ).wrap()
      )
        .gap(6)
        .align('stretch'),
      message(error, 'new.error'),
      Row(
        Button('Create Project')
          .role('default')
          .enabled(() => !busy.get() && name.get().trim() !== '')
          .testId('new.create')
          .onClick(create)
      ),
      caption('Setting up a machine takes a few minutes the first time, while its tools are downloaded.').wrap()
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
      Composite('Banner', { severity: 'Error', title: 'This board can’t be read', message: problem }).testId(
        'board.problem'
      ),
      caption('Fix the file and restart. Nothing in it has been changed.').wrap()
    );
  }
  const edits = live.edits.get();
  if (edits) return own('review', reviewEdits(desk, live, edits));
  if (!desk.customizing.get()) {
    const board =
      live.machine.power.get() === 'running'
        ? desk.extensions.part('board', () => blocks(desk, live, width))
        : own('power', power(desk, live));
    if (live.name !== SELF || !desk.host.self?.edited) return board;
    return Column(
      Composite('Banner', {
        severity: 'Info',
        title: 'You’re using Appliance with your changes',
        message: 'To undo every change, go back to the original.',
        action: 'Use Original…',
      }).onInvoke(() => desk.restoreSelf()),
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
  const words = {
    starting: ['Starting', 'You can use its terminal when it’s ready.'],
    stopping: ['Stopping', 'Its files are kept.'],
    stopped: ['Stopped', `Start ${name} to use its terminal and cards. Its files are as you left them.`],
    missing: ['Not Set Up', 'Setup did not finish. Nothing has been built in it yet.'],
    running: ['', ''],
  }[now];
  const still = now === 'stopped' || now === 'missing';
  return Column(
    title(words[0]),
    Text(words[1]).color(colors.secondaryLabel).wrap(),
    ...(error ? [Text(error).color(colors.danger).wrap().testId('power.error')] : []),
    ...(still
      ? [
          Row(
            Button(now === 'missing' ? 'Set Up' : 'Start')
              .role('default')
              .testId('power.start')
              .onClick(() => void desk.start(live)),
            ...(now === 'missing' ? [Button('Remove from List').onClick(() => void desk.forget(live))] : [])
          ).gap(8),
        ]
      : [Composite('ProgressView', { indeterminate: true, label: words[0] })]),
    // The progress so far, or what led to the error.
    ...(still && !error ? [] : [log(live.machine.setup, 2000, 'Progress').grow()])
  )
    .padding(20)
    .gap(12)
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
        Composite('EmptyState', {
          title: 'Build This Board',
          message:
            'Run a command below, then pin it to the toolbar. Add cards for what you want to keep in view, like tests, a server or a page.',
          action: 'Add Cards',
        })
          .onInvoke(() => desk.customize(null))
          .testId('board.empty')
          .grow()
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
          .padding({ left: 16, top: 16, right: 16, bottom: 72 })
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

const statusColor = (status: Status) => {
  if (status.is === 'running') return colors.info;
  if (status.is === 'failed' || (status.is === 'done' && status.code > 0)) return colors.danger;
  return status.is === 'done' && status.code === 0 ? colors.success : colors.secondaryLabel;
};

function card(desk: Desk, live: Live, block: Block) {
  const now = live.runs.get(block.id)!;
  const { id, kind, source } = block;
  const active = () => (kind === 'preview' ? now.page.get() !== null : now.status.get().is === 'running');
  const loading = () => kind === 'preview' && now.status.get().is === 'running';
  const label = () => {
    if (loading()) return 'Loading…';
    if (kind === 'preview') return active() ? 'Close' : 'Load';
    if (active()) return 'Stop';
    return now.status.get().is === 'idle' ? 'Run' : 'Run Again';
  };
  const head: Child[] = [icon(KIND_ICON[kind]), heading(block.title).truncation('end').grow().minWidth(0)];
  head.push(pin(desk, live, `block.${id}`));
  if (runs(kind)) {
    head.push(
      caption(() => statusLabel(now.status.get()))
        .color(() => statusColor(now.status.get()))
        .testId(`block.${id}.status`)
    );
  }
  if (kind === 'preview') {
    const large = () => desk.enlarged.get() === id;
    head.push(
      Show(active, () =>
        Button(() => (large() ? 'Shrink' : 'Enlarge'))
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
        .accessibilityLabel(() => `${label()} ${block.title}`)
        .testId(`block.${id}.run`)
        .enabled(() => !loading())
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
      desk.thread.get()?.about === 'part' && desk.thread.get()?.part === `block.${id}`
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

function body(desk: Desk, live: Live, { id, kind, source }: Block): Child {
  if (kind === 'note') return Text(source).wrap().selectable();
  const now = live.runs.get(id)!;
  if (kind === 'preview') {
    return Dyn(() => {
      const url = now.page.get();
      if (url) {
        const view = Composite('WebView', { url }).alignSelf('stretch');
        return desk.enlarged.get() === id ? view.grow() : view.height(264);
      }
      const status = now.status.get();
      return status.is === 'failed'
        ? Text(status.why).color(colors.danger).wrap().testId(`block.${id}.problem`)
        : caption(source || 'No address yet. Load opens its settings.').truncation('middle');
    }).grow();
  }
  const started = computed(() => now.status.get().is !== 'idle');
  return Dyn(() =>
    started.get()
      ? Column(log(now.out, 2000, 'Output').grow())
          .height(132)
          .align('stretch')
      : // What Run will do, before it does: the board may be someone else's.
        (source ? mono(source) : caption('No command yet. Run opens its settings.'))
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

/** Deal buttons to rows by a generous guess of their widths: rows do not wrap. */
export function dealRows(titles: string[], room: number): number[] {
  const rows = [0];
  let used = 0;
  for (const text of titles) {
    const wide = [...text].length * 8 + 36;
    if (used > 0 && used + wide > room) {
      rows.push(0);
      used = 0;
    }
    used += wide;
    rows[rows.length - 1]++;
  }
  return rows;
}

function toolbar(desk: Desk, live: Live, width: () => number, mac: boolean) {
  const actions = computed(() => JSON.stringify(live.board.get().toolbar));
  const rows = computed(() => {
    const wide = (a: Action) => buttonTitle(a) + ' '.repeat(notesOn(live, `run.${a.id}`).length ? 5 : 0);
    return dealRows(live.board.get().toolbar.map(wide), width() - 24).join();
  });
  return Dyn(() => {
    const all = JSON.parse(actions.get()) as Action[];
    if (all.length === 0) {
      return Surface(caption('Your toolbar. Run a command below, then pin it here.'))
        .padding([12, 10])
        .testId('toolbar');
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
            return Row(button, pin(desk, live, `run.${action.id}`))
              .gap(4)
              .align('center');
          })
        ).gap(8)
      );
    return Surface(...lines)
      .padding([12, 8])
      .gap(8)
      .testId('toolbar');
  }).shrink(0);
}

function shell(desk: Desk, live: Live) {
  const on = () => live.machine.power.get() === 'running';
  const running = () => live.status.get().is === 'running';
  const pinnable = () => {
    const last = live.last.get();
    return !!last && !live.board.get().toolbar.some((a) => a.run === last);
  };
  const head = Row(
    caption(() => `${live.name}:${live.folder.get()}`)
      .truncation('middle')
      .grow()
      .minWidth(0)
      .testId('shell.folder'),
    pin(desk, live, 'shell'),
    caption(() => {
      if (!on()) return 'Not ready';
      const status = live.status.get();
      return status.is === 'idle' ? 'Ready' : statusLabel(status);
    }).testId('shell.status'),
    Button('Stop')
      .controlSize('small')
      .tooltip('Interrupt the command. Press again to end the terminal session.')
      .testId('shell.stop')
      .enabled(running)
      .onClick(() => desk.stop()),
    Button('Pin to Toolbar')
      .controlSize('small')
      .tooltip('Keep the last command as a toolbar button')
      .testId('shell.pin')
      .enabled(pinnable)
      .onClick(() => void desk.pin())
  );
  const input = TextInput()
    .bind(live.draft)
    .placeholder('Type a command')
    .accessibilityLabel('Command')
    .testId('shell.input')
    .enabled(on)
    .onSubmit(() => {
      if (live.status.peek().is === 'running') return;
      const command = live.draft.peek();
      live.draft.set('');
      desk.runInShell(live, command);
    });
  return Surface(
    Divider(),
    head.gap(8).align('center').padding([12, 6]),
    log(live.shell, 5000, 'Terminal').grow(),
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

/** Changes to Appliance itself, all of them, before any of it runs. */
function reviewEdits(desk: Desk, live: Live, edits: Edit[]) {
  const busy = signal(false);
  const error = signal('');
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
  const what = ({ before, after }: Edit) => (before === null ? ' (new)' : after === null ? ' (removed)' : '');
  return scroll(
    title('Changes to Appliance'),
    Text(
      'Read them first. Appliance has full access to your computer, and so will this code. When you use it, Appliance opens again, and commands running in terminals and cards stop.'
    ).wrap(),
    Row(
      // It ends what is running, so as in a question the way out is the default.
      Button(() => (busy.get() ? 'Checking That It Starts…' : 'Use and Reopen'))
        .role('destructive')
        .testId('review.use')
        .enabled(() => !busy.get())
        .onClick(() => void use()),
      Button('Not Now')
        .role('default')
        .testId('review.later')
        .enabled(() => !busy.get())
        .onClick(() => live.edits.set(null)),
      Button('Discard')
        .testId('review.discard')
        .enabled(() => !busy.get())
        .onClick(() => void desk.dropEdits(live))
    ).gap(8),
    message(error, 'review.error'),
    ...edits.map((edit) =>
      Surface(
        heading(`${edit.file}${what(edit)}`),
        ...hunks(edit).flatMap(({ line, runs }) => [
          caption(`Line ${line}`),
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
          title('Agents').grow(),
          Button('Done')
            .testId('agents.done')
            .onClick(() => desk.goBack())
        ).align('center'),
        Text('Who can work on your comments. The one you choose here is offered first.')
          .color(colors.secondaryLabel)
          .wrap(),
        ...(states
          ? desk.kinds.get().map((kind) => {
              const state = states.find((s) => s.id === kind.id);
              // How a plugin's agent signs in is its own affair, inside the appliance.
              return agentCard(desk, kind, state ?? { id: kind.id, ready: true, detail: `From ${kind.from}` });
            })
          : [caption('Looking for your agents…')]),
        Row(
          Button('Check Again')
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
  const error = signal('');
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
      Button(() => (chosen() ? 'Chosen' : 'Choose'))
        .controlSize('small')
        .accessibilityLabel(() => `${chosen() ? 'Chosen' : 'Choose'}: ${name}`)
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
        Select(['Choose…', ...picks.map((c) => c.title)])
          .selected(() => picked() + 1)
          .accessibilityLabel(`${pick} for ${name}`)
          .testId(`agents.${id}.pick`)
          .onSelect((n) => {
            const { [id]: _, ...others } = desk.settings.peek().picks;
            void desk.saveSettings({ picks: n > 0 ? { ...others, [id]: picks[n - 1].id } : others });
          })
          .grow()
      )
        .gap(8)
        .align('center')
    );
  }
  if (run) rows.push(caption(`Runs ${plainly(run)}`).wrap());
  else if (inside && state.ready) {
    rows.push(
      Row(
        Button('Remove Key…')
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
                  .placeholder('API key')
                  .accessibilityLabel(`API key for ${name}`)
                  .testId(`agents.${id}.key`)
                  .onSubmit(save)
                  .autofocus()
                  .grow(),
                Button('Save')
                  .role('default')
                  .enabled(() => key.get().trim() !== '')
                  .testId(`agents.${id}.save`)
                  .onClick(save)
              )
                .gap(8)
                .align('center'),
              message(error, `agents.${id}.error`),
              caption('It stays on this computer. Projects can use it, but never see it.').wrap()
            )
              .gap(8)
              .align('stretch')
          : Row(
              Button('Add API Key')
                .controlSize('small')
                .testId(`agents.${id}.add`)
                .onClick(() => adding.set(true))
            )
      )
    );
    if (id === 'claude-code') {
      rows.push(
        caption(
          'To use your Claude account instead, run “appliance agent login --oauth” in this computer’s own terminal, then check again.'
        ).wrap()
      );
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
    const board = live.board.get();
    const id = desk.editing.get();
    const action = board.toolbar.find((a) => a.id === id);
    const block = board.blocks.find((b) => b.id === id);
    if (action || block) return scroll(editor(desk, live, action, block));
    const add = async (change: (id: (made: string) => void) => Parameters<Desk['edit']>[0], open: boolean) => {
      let made = '';
      if (
        (await desk.edit(
          change((id) => (made = id)),
          live
        )) &&
        open
      )
        desk.editing.set(made);
    };
    // What is added is a copy: the board does not need the plugin after that.
    const offer = (title: string, does: string, picture: string, id: string, onAdd: () => void) =>
      Row(
        icon(picture),
        Column(Text(plainly(title)).truncation('end'), caption(plainly(does)).truncation('end'))
          .grow()
          .minWidth(0),
        Button('Add').controlSize('small').accessibilityLabel(`Add ${title}`).testId(id).onClick(onAdd)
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
        title('Customize').grow(),
        Button('Done')
          .testId('customize.done')
          .onClick(() => desk.customizing.set(false))
      ).align('center'),
      items(
        desk,
        live,
        'Toolbar',
        board.toolbar.map((a) => ({ ...a, icon: 'terminal' }))
      ),
      Row(
        Button('Add Button')
          .testId('customize.add-button')
          .onClick(() => void add((made) => (b) => made(addAction(b, 'New Button', '')), true))
      ),
      items(
        desk,
        live,
        'Cards',
        board.blocks.map((b) => ({ ...b, icon: KIND_ICON[b.kind] }))
      ),
      offers('Add a Card', BUILT_IN),
      ...active(desk.plugins.get() ?? [])
        .filter((plugin) => plugin.buttons.length + plugin.blocks.length > 0)
        .map((plugin) => offers(`From ${plainly(plugin.name)}`, plugin))
    );
  }).grow();
}

/** Rows to open, reorder and remove what the board has. */
function items(desk: Desk, live: Live, name: string, all: { id: string; title: string; icon: string }[]) {
  const small = (label: string, what: string, item: { id: string; title: string }) =>
    Button(label)
      .controlSize('small')
      .buttonStyle('plain')
      .accessibilityLabel(`${what} ${item.title}`)
      .tooltip(what)
      .testId(`item.${item.id}.${what.toLowerCase().replace(' ', '-')}`);
  return Column(
    heading(name),
    ...(all.length ? [] : [caption('Nothing here yet.')]),
    ...all.map((item, n) =>
      Row(
        icon(item.icon),
        Text(item.title).truncation('end').grow().minWidth(0).margin([8, 2]),
        small('Edit', 'Edit', item).onClick(() => desk.editing.set(item.id)),
        small('↑', 'Move up', item)
          .enabled(() => n > 0)
          .onClick(() => void desk.edit((b) => shiftItem(b, item.id, -1), live)),
        small('↓', 'Move down', item)
          .enabled(() => n + 1 < all.length)
          .onClick(() => void desk.edit((b) => shiftItem(b, item.id, 1), live)),
        small('✕', 'Remove', item).onClick(() => void desk.remove(item.id, item.title))
      ).align('center')
    )
  )
    .gap(4)
    .align('stretch');
}

/** The details of one button or block, saved together. */
function editor(desk: Desk, live: Live, action?: Action, block?: Block) {
  const id = (action ?? block)!.id;
  const label = block ? SOURCE[block.kind].label : 'Command';
  const name = signal((action ?? block)!.title);
  const source = signal(action?.run ?? block!.source);
  const confirm = signal(!!action?.confirm);
  const error = signal('');
  const save = async () => {
    const [text, value] = [name.peek().trim(), label === 'Text' ? source.peek() : source.peek().trim()];
    const asks = confirm.peek();
    if (!text) return error.set('Give it a title.');
    if (label === 'Command' && !value) return error.set('Enter the command to run.');
    if (label === 'Address' && !isAddress(value))
      return error.set('Enter an address starting with http:// or https://, or app: and an installed app’s name.');
    const saved = await desk.edit((b) => {
      const button = b.toolbar.find((a) => a.id === id);
      if (button) Object.assign(button, { title: text, run: value, confirm: asks || undefined });
      const card = b.blocks.find((c) => c.id === id);
      if (card) Object.assign(card, { title: text, source: value });
    }, live);
    if (saved) desk.editing.set(null);
  };
  const field = (what: string, control: Child) => Column(caption(what), control).gap(6).align('stretch');
  return Column(
    title(action ? 'Edit Button' : 'Edit Card'),
    field('Title', Row(TextInput().bind(name).accessibilityLabel('Title').testId('edit.title').grow())),
    field(
      label,
      label === 'Text'
        ? Row(TextArea().bind(source).accessibilityLabel(label).testId('edit.source').height(120).grow())
        : Row(TextInput().bind(source).accessibilityLabel(label).testId('edit.source').onSubmit(save).grow())
    ),
    ...(action ? [Checkbox('Ask before running').bind(confirm).testId('edit.confirm')] : []),
    ...(label === 'Address'
      ? [
          caption(
            'http://localhost:5173 is a server inside this project. app:journal is an app installed on this computer.'
          ).wrap(),
        ]
      : []),
    message(error, 'edit.error'),
    Row(
      Button('Save').role('default').testId('edit.save').onClick(save),
      Button('Cancel')
        .role('cancel')
        .testId('edit.cancel')
        .onClick(() => desk.editing.set(null))
    ).gap(8)
  )
    .gap(14)
    .align('stretch');
}
