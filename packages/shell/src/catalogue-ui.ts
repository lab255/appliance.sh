/** The Catalogue's pages, and Settings. */

import {
  Button,
  Column,
  computed,
  Divider,
  Dyn,
  effect,
  List,
  onCleanup,
  Row,
  Show,
  signal,
  Surface,
  Text,
  TextInput,
  ui,
  type Child,
} from 'aluminium';
import { appPage, asks, byline, day, sameAs, vouched, wayTo } from './app-ui.ts';
import { ABOUT, BROWSE, BUILD, INSTALLED, PLAYER, PLUGINS, SETTINGS } from './applets.ts';
import { hintInLine, ownComments } from './comments-ui.ts';
import type { Desk } from './desk.ts';
import type { Release } from './host.ts';
import { APART, CARD, door, grid, leads, ofCard, onCard, part, ours, yours } from './home-ui.ts';
import {
  buttons,
  caption,
  card,
  chip,
  fill,
  heading,
  own,
  pressedByReturn,
  scroll,
  select,
  tell,
  tells,
  tile,
  title,
  type Rows,
} from './parts.ts';
import { withWhy } from './failures.ts';
import type { Listing, Owned } from './shelf.ts';
import { opened } from './remote-ui.ts';
import {
  atComputer,
  atComputerSays,
  banner,
  details,
  empty,
  failed,
  loading,
  offline,
  trouble,
  troubleSays,
} from './states.ts';
import { colors, systemOf } from './tokens.ts';
import { webPage } from './web-page.ts';
import { words } from './words.ts';

/** The page at `place`, if it is one of the Catalogue's. `drawn`: in a browser, which has no toolbar for the search field and no dialog for files. */
export function cataloguePage(desk: Desk, place: string, width: () => number, drawn: boolean): Child {
  if (place.startsWith(PLAYER)) return player(desk, place.slice(PLAYER.length), width);
  if (place.startsWith(ABOUT)) return own('app', appPage(desk, place.slice(ABOUT.length), width));
  if (place === BUILD) return own('build', build(desk));
  return place === INSTALLED
    ? own('installed', installed(desk, width, drawn))
    : own('browse', browse(desk, width, drawn));
}

/** After the last key, how long until it is said what a search found. In milliseconds. */
const TYPED = 500;

function browse(desk: Desk, width: () => number, drawn: boolean) {
  const { shelf } = desk;
  const per = computed(() => Math.min(3, Math.max(1, Math.floor(width() / CARD))));
  const old = computed(() => {
    const listings = shelf.listings.get();
    if (!listings || !shelf.stale.get()) return null;
    const { unverified, unverifiedOld, offline, offlineHelp, offlineEmpty } = words.browse;
    if (shelf.refused.get()) return { title: unverified, message: unverifiedOld };
    return { title: offline, message: listings.length ? offlineHelp : offlineEmpty };
  });
  tells(() => {
    const why = shelf.trouble.get();
    if (why) return troubleSays(why, words.browse, desk.host.packaged).join('. ');
    const now = !shelf.looking.get() && old.get();
    return now ? `${now.title}. ${now.message}` : '';
  });
  /** What was found takes the place of the sections. */
  const searches = computed(
    () => !!shelf.listings.get()?.length && (shelf.query.get().trim() !== '' || shelf.category.get() !== '')
  );
  // One that is installed is in no other section. By their ids, so that what does not change is not drawn anew.
  const left = computed(() => {
    const have = new Set(shelf.owned.get()?.map(({ id }) => id));
    const all = (shelf.listings.get() ?? []).filter(({ id }) => !have.has(id));
    const large = all.filter(({ tier }) => tier === 'first-party').slice(0, LARGE);
    return JSON.stringify([large, all.filter((item) => !large.includes(item))]);
  });
  const sections = (): Listing[][] => JSON.parse(left.get());
  const here = computed(() => JSON.stringify(searches.get() ? [] : (shelf.owned.get() ?? [])));
  const alone = computed(() => here.get() === '[]');
  let typed = false;
  effect(() => {
    shelf.query.get();
    shelf.category.get();
    // Only what is searched for from here on.
    if (!typed) return void (typed = true);
    const timer = setTimeout(() => {
      if (!shelf.listings.peek()) return;
      const { length } = shelf.found.peek();
      tell(length ? words.browse.found(length) : words.browse.none);
    }, TYPED);
    onCleanup(() => clearTimeout(timer));
  });
  return scroll(
    ...(drawn
      ? [
          browseHead(
            desk,
            computed(() => per.get() > 1)
          ),
        ]
      : []),
    Column(
      Show(
        // Not above another note, which says more now.
        () => desk.welcomes.get(),
        () =>
          Column(
            banner('note', {
              id: 'browse.welcome',
              title: words.browse.welcome,
              message: words.browse.welcomeHelp,
              close: () => desk.welcome.set(false),
            })
          )
            .margin({ bottom: 16 })
            .align('stretch')
      ),
      Dyn(() => {
        const all = JSON.parse(here.get()) as Owned[];
        return all.length ? yours(desk, all, per.get(), width) : Column();
      }),
      Dyn(() => {
        const why = shelf.trouble.get();
        if (why)
          // A Return that is meant for a card must not try again.
          return apart(
            trouble('browse.trouble', why, words.browse, () => void shelf.refresh(), desk.host.packaged, alone.get())
          );
        const listings = shelf.listings.get();
        // Until it is known what is here, an app would be in the wrong section.
        if (!listings || !(shelf.owned.get() || shelf.ownTrouble.get())) {
          const cancel = () => (shelf.listings.peek() ? shelf.stopListing() : shelf.stopBrowsing());
          return apart(loading(words.browse.loading, { cancel }));
        }
        const note = old.get();
        // There is nothing to search in. An old list is told below, as there may be something by now.
        if (!listings.length && !note) {
          return empty({
            id: 'browse.empty',
            icon: 'grid',
            title: words.browse.empty,
            message: desk.host.remote ? words.browse.emptySoon : words.browse.emptyHelp,
            calm: true,
            actions: [
              {
                title: words.browse.again,
                id: 'browse.again',
                run: () => void shelf.browse(),
                enabled: () => !shelf.looking.get(),
              },
              ...(desk.host.remote
                ? []
                : [{ title: words.installed.addFile, id: 'browse.file', run: () => desk.go(INSTALLED) }]),
            ],
          });
        }
        const checked = shelf.checked.get();
        return Column(
          ...(note
            ? [
                apart(
                  offline({
                    id: 'browse.offline',
                    ...note,
                    checked: checked ? day(checked) : undefined,
                    again: () => void shelf.browse(),
                    busy: () => shelf.looking.get(),
                  })
                ),
              ]
            : []),
          ...(listings.length ? [toGet(desk, { width, per, searches, sections, checked: note ? null : checked })] : [])
        ).align('stretch');
      }),
      Show(
        () => !searches.get() && !desk.prefs.get()!.workspace && !desk.host.remote,
        () => door(desk, () => per.get() > 1)
      )
    ).align('stretch')
  );
}

const apart = (it: Child) => Column(it).margin({ bottom: APART }).align('stretch');

/** How many of Appliance's own apps are large. */
const LARGE = 2;

/** What there is to get: Appliance's own, the others, or what was searched for. */
function toGet(
  desk: Desk,
  {
    width,
    per,
    searches,
    sections,
    checked,
  }: {
    width: () => number;
    per: { get(): number };
    searches: { get(): boolean };
    /** Those of Appliance that are large, and all others. */
    sections: () => Listing[][];
    checked: Date | null;
  }
) {
  const { shelf } = desk;
  const cards = (all: Listing[]) =>
    grid(
      all.map((item) => [item.id, listing(desk, item)]),
      per.get()
    );
  const row = computed(() => {
    if (searches.get()) return 'found';
    const [large, more] = sections();
    if (more.length) return large.length ? 'more' : 'apps';
    return large.length ? 'none' : 'every';
  });
  return Column(
    Dyn(() => {
      const [large] = searches.get() ? [[]] : sections();
      // Where nothing follows that says when the list was read, it is said here.
      const beside = checked && row.get() === 'none' ? [checkedAt(checked)] : [];
      return large.length ? ours(desk, large, per.get(), beside) : Column();
    }),
    Show(
      () => row.get() !== 'none',
      () =>
        part(
          'home.more',
          // It stays while the sections come and go, and with it the focus.
          Show(
            () => row.get() !== 'every',
            () =>
              narrower(desk, width, checked, {
                says: () => (row.get() === 'more' ? words.home.more : row.get() === 'apps' ? words.home.apps : ''),
                chooses: () => row.get() === 'found' || sections()[1].length > 1,
              })
          ),
          Dyn(() => {
            const is = row.get();
            if (is === 'every') {
              const every = Text(words.home.every).color(colors.secondaryLabel).wrap().testId('home.every');
              if (!checked) return every;
              return per.get() > 1
                ? Row(every.grow().minWidth(0), checkedAt(checked)).gap(12).align('center')
                : Column(every, checkedAt(checked)).gap(4).align('stretch');
            }
            if (is !== 'found') return cards(sections()[1]);
            const found = shelf.found.get();
            if (found.length) return cards(found);
            return empty({
              id: 'browse.none',
              icon: 'search',
              title: words.browse.none,
              message: words.browse.noneHelp,
              actions: [{ title: words.browse.showAll, id: 'browse.all', run: () => shelf.showAll() }],
            });
          })
        )
    )
  ).align('stretch');
}

/** What a window with a toolbar has there: the name of the page, and the search field. */
function browseHead(desk: Desk, wide: { get(): boolean }) {
  const { shelf } = desk;
  const some = computed(() => !!shelf.listings.get()?.length);
  return Dyn(() => {
    if (!some.get()) return title(words.catalogue);
    const search = TextInput()
      .bind(shelf.query)
      .placeholder(words.browse.search)
      .accessibilityLabel(words.browse.searchLabel)
      .testId('browse.search');
    return wide.get()
      ? Row(title(words.catalogue).grow(), search.width(220)).gap(12).align('center')
      : Column(title(words.catalogue), Row(search.grow())).gap(12).align('stretch');
  });
}

/** A generous guess of what the categories take side by side. A Mac has the smallest letters, and always the same. */
const sideBySide = (all: string[]) => {
  const letter = systemOf(navigator.platform) === 'mac' ? 7 : 8;
  return all.reduce((wide, name) => wide + [...name].length * letter + 29, 0);
};

/** When it was looked at. */
const checkedAt = (when: Date, id = 'browse.checked') =>
  caption(
    when.toDateString() === new Date().toDateString()
      ? words.browse.checkedAt(when.toLocaleTimeString(undefined, { timeStyle: 'short' }))
      : words.browse.checked(day(when))
  )
    .shrink(0)
    .testId(id);

/** What the name of the section takes beside them. */
const NAME = 100;

/** The name of the section, the categories, side by side where they fit, and when the list was checked. */
function narrower(
  desk: Desk,
  width: () => number,
  checked: Date | null,
  { says, chooses }: { says: () => string; chooses: () => boolean }
) {
  const { shelf } = desk;
  const all = [words.browse.all, ...shelf.categories.get()];
  const now = () => Math.max(0, all.indexOf(shelf.category.get()));
  const choose = (n: number) => shelf.category.set(n ? all[n] : '');
  // What the page leaves free on both sides, and what is beside them. The name counts also while it is not there:
  // choosing one takes it away, and has to leave what was pressed as it is.
  const fits = computed(() => sideBySide(all) <= width() - 40 - NAME);
  const beside = computed(() => !chooses() || sideBySide(all) <= width() - 220 - NAME);
  const some = computed(chooses);
  const name = computed(says);
  const controls = Dyn(() =>
    Row(
      ...(!shelf.categories.get().length || !some.get()
        ? []
        : fits.get()
          ? [
              ui.Segmented({
                items: all,
                selected: now,
                a11yLabel: words.browse.category,
                testId: 'browse.category',
                onSelect: choose,
              }),
            ]
          : [
              select({
                items: all,
                selected: now,
                a11yLabel: words.browse.category,
                testId: 'browse.category',
                onSelect: choose,
              }),
            ]),
      ...(fits.get() ? [Column().grow()] : []),
      ...(checked && beside.get() ? [checkedAt(checked)] : [])
    )
      .gap(12)
      .align('center')
      .justify('end')
  );
  const line = Row(
    Show(
      () => name.get() !== '',
      () => heading(() => name.get()).accessibilityRole('heading')
    ).shrink(0),
    controls.grow().minWidth(0)
  )
    .gap(12)
    .align('center');
  // In a narrow window the time is below.
  return Column(
    line,
    Show(
      () => !!checked && !beside.get(),
      () => checkedAt(checked!).margin({ top: 4 })
    )
  ).align('stretch');
}

/** The room kept for a card's button, whatever it says. */
const BUTTON = 100;

/** A card, all of which opens the app's page but for its button, which is beside it for the keyboard and drawn over it. */
function listing(desk: Desk, item: Listing) {
  const go = () => desk.go(ABOUT + item.id);
  const { is, label, may } = wayTo(desk, item);
  return Row(
    leads(
      desk,
      item.id,
      card(
        `browse.${item.id}`,
        Row(
          tile(item.name),
          Column(
            Column(heading(item.name).truncation('end'), vouched(item))
              .gap(2)
              .align('stretch')
              .margin({ right: BUTTON - 12 }),
            Text(item.about).color(colors.secondaryLabel).wrap().lineLimit(2).truncation('end')
          )
            .gap(6)
            .align('stretch')
            .grow()
            .width(0)
            .minWidth(0)
        )
          .gap(12)
          .align('start')
      )
        .grow()
        .width(0)
        .minWidth(0)
        .margin({ right: -BUTTON }),
      words.page.card(item.name, byline(item), item.about),
      go
    ),
    Column(
      onCard(
        desk,
        item.id,
        `browse.${item.id}`,
        Button(label)
          .accessibilityLabel(() => words.choice(label(), item.name))
          .testId(`browse.${item.id}.get`)
          .enabled(may)
          .onClick(() => (is() === 'open' ? desk.go(PLAYER + item.id) : go()))
      )
    )
      .width(BUTTON)
      .shrink(0)
      .padding(12)
      .align('end')
  ).align('stretch');
}

/** What a row needs to have its buttons beside it, and what its state and all of its buttons take there. */
const ROW = 620;
const STATE = 76;
const WAYS = 236;

function installed(desk: Desk, width: () => number, drawn: boolean) {
  const { shelf } = desk;
  const { file } = shelf;
  /** What the one at this path asks for. What one in the Catalogue does is on its page. */
  const asked = () => {
    const now = shelf.asking.get();
    return now && now.what.source === file.get() ? now : null;
  };
  const question = () => {
    const now = asked();
    if (!now) return null;
    const have = shelf.owned.get()?.find(({ id }) => id === now.name);
    return Column(asks(desk, now, have?.name ?? now.name, !!have))
      .maxWidth(420)
      .align('stretch');
  };
  const openFile = { title: words.installed.openFile, id: 'installed.open-file', run: () => shelf.choose() };
  const wide = computed(() => width() >= ROW);
  const says = {
    ...words.installed,
    unavailable: words.browse.unavailable,
    unavailableHelp: words.browse.unavailableHelp,
  };
  tells(() => {
    const why = shelf.ownTrouble.get();
    return why ? troubleSays(why, says, desk.host.packaged).join('. ') : '';
  });
  return scroll(
    Column(
      Row(
        title(words.installed.title).grow().minWidth(0),
        ...(drawn
          ? []
          : [
              // With nothing installed it is in the middle of the page.
              Show(
                () => !!shelf.owned.get()?.length || !!shelf.ownTrouble.get(),
                () =>
                  Button(openFile.title)
                    .testId(openFile.id)
                    .enabled(() => !shelf.busy.get())
                    .onClick(openFile.run)
              ),
            ])
      )
        .gap(8)
        .align('center'),
      // What a file asks for is at the top too, however long the list is.
      // A browser may not name one of this computer.
      ...(desk.host.remote ? [] : [drawn ? byPath(desk, question) : chosen(desk, question)])
    ).align('stretch'),
    Dyn(() => {
      const why = shelf.ownTrouble.get();
      if (why) return trouble('installed.trouble', why, says, () => void shelf.list(), desk.host.packaged, !asked());
      const all = shelf.owned.get();
      if (!all) return loading(words.installed.loading, { cancel: () => shelf.stopListing() });
      if (!all.length) {
        return empty({
          id: 'installed.empty',
          icon: 'download',
          title: words.installed.empty,
          message: words.installed.emptyHelp,
          actions: [
            { title: words.installed.browse, id: 'installed.browse', run: () => desk.go(BROWSE) },
            ...(drawn ? [] : [openFile]),
          ],
          // Return is for the question, whose first button says no.
          calm: !!asked(),
        });
      }
      const beside = wide.get();
      return card(
        'installed.list',
        ...all.flatMap((item, at) => [...(at ? [Divider()] : []), row(desk, item, beside)])
      );
    })
  );
}

/** What became of the file that was chosen: that it is being read, and what it asks for. */
const chosen = ({ shelf }: Desk, question: () => Child | null) =>
  Dyn(() => {
    const now = question();
    if (now) return Column(now).margin({ top: 16 }).align('stretch');
    if (!shelf.adding.get()) return Column();
    const name = shelf.file.peek().split(/[\\/]/).pop()!;
    return Column(loading(words.installed.reading(name)))
      .margin({ top: 16 })
      .align('stretch');
  });

/** For a browser with sample data: the path of an app's file. */
function byPath({ shelf }: Desk, question: () => Child | null) {
  const { file, adding } = shelf;
  const add = () => file.peek().trim() && !adding.peek() && void shelf.install(file.peek().trim());
  return Column(
    heading(words.installed.addFile),
    Row(
      TextInput()
        .bind(file)
        .placeholder(words.installed.fileExample)
        .accessibilityLabel(words.installed.file)
        .testId('installed.file')
        .enabled(() => !adding.get())
        .onSubmit(add)
        .grow(),
      Button(() =>
        shelf.busy.get() && shelf.busy.get() === file.get() ? words.installed.installing : words.installed.install
      )
        .testId('installed.add')
        .enabled(() => file.get().trim() !== '' && !adding.get() && !shelf.busy.get())
        .onClick(add)
    ).gap(8),
    caption(words.installed.fileHelp).wrap(),
    Dyn(() => question() ?? Column())
  )
    .margin({ top: 16 })
    .gap(8)
    .align('stretch');
}

/** An app that is installed. What it is opens its page. `beside`: there is room for the buttons beside that. */
function row(desk: Desk, item: Owned, beside: boolean) {
  const { shelf } = desk;
  const over = signal(false);
  const small = (title: string, id: string, run: () => void) => ({
    title,
    draw: () =>
      Button(title)
        .controlSize('small')
        .accessibilityLabel(words.does(title, item.name))
        .testId(`installed.${item.id}.${id}`)
        .enabled(() => !shelf.busy.get())
        .onClick(run),
  });
  const ways = [
    ...(item.opens ? [small(words.open, 'open', () => desk.go(PLAYER + item.id))] : []),
    ...(item.running ? [small(words.stop, 'stop', () => void shelf.stop(item))] : []),
    ...(desk.host.remote ? [] : [small(words.installed.uninstall, 'uninstall', () => shelf.uninstall(item))]),
  ];
  /** They are beside what the row is known by. */
  const its = (view: Child) => ofCard(`installed.${item.id}`, view);
  const facts = words.installed.facts(item.version, item.publisher, item.opens);
  const state = chip(() => (item.trouble ? 'failed' : item.running ? 'running' : 'stopped'), item.name, {
    id: `installed.${item.id}.state`,
  });
  const what = Surface(
    Row(
      tile(item.name, 40),
      Column(heading(item.name).truncation('end'), caption(facts).wrap())
        .gap(2)
        .align('stretch')
        .grow()
        .width(0)
        .minWidth(0)
    )
      .gap(12)
      .align('center')
  )
    // No higher, as its ring needs the rest of the gap to what is below.
    .padding([6, 2])
    .margin([-6, -2])
    .cornerRadius(8)
    .background(() => (over.get() ? colors.fillHover : colors.clear))
    .align('stretch')
    .grow()
    .width(0)
    .minWidth(0)
    .testId(`installed.${item.id}`)
    .accessibilityRole('button')
    .accessibilityLabel(words.installed.row(item.name, facts))
    .onHover((on) => over.set(on))
    .onClick(() => desk.go(ABOUT + item.id));
  pressedByReturn(what);
  const all = (...parts: Child[]) =>
    Column(...parts)
      .gap(8)
      .align('stretch');
  const top = Row(
    what,
    // As wide in every row, so that the states are below each other.
    ...(beside
      ? [
          Row(state).width(STATE).shrink(0),
          Row(its(buttons(ways, true)))
            .minWidth(WAYS)
            .shrink(0)
            .justify('end'),
        ]
      : [state])
  )
    .gap(16)
    .align('center');
  const said = Text(words.app.itself).wrap();
  if (!item.trouble) return beside ? top : all(top, its(buttons(ways, true)));
  const { exit } = item.trouble;
  if (!exit) return all(top, said, ...(beside ? [] : [its(buttons(ways, true))]));
  return details(
    `installed.${item.id}`,
    words.app.exit(exit),
    (more) =>
      beside
        ? all(top, Row(said.grow().minWidth(0), its(more.draw())).gap(16).align('center'))
        : all(top, said, its(buttons([...ways, more], true))),
    item.name
  );
}

/** What the line above an app's own page needs for its name and the hint beside it. */
const BOTH = 600;

/** An installed appliance, in use. */
function player(desk: Desk, id: string, width: () => number) {
  const hinted = computed(() => desk.waits.get() && desk.showsApp());
  const alone = () => hinted.get() && width() < BOTH;
  const { shelf } = desk;
  const name = () => shelf.owned.get()?.find((o) => o.id === id)?.name ?? id;
  tells(() => {
    const [why, lacks] = [shelf.pageTrouble.get(), shelf.lacks.get()];
    const title = words.app.failed(shelf.owned.peek()?.find((o) => o.id === id)?.name ?? id);
    if (why?.is === 'computer') return atComputerSays(why.why);
    return why ? withWhy(title, why.why) : lacks ? `${title}. ${words.app.lacks(lacks)}` : '';
  });
  return Column(
    Row(
      heading(name)
        .truncation('end')
        .grow()
        .minWidth(0)
        // Beside the hint, where there is room for both.
        .hidden(alone),
      Row()
        .grow()
        .hidden(() => !alone()),
      Show(
        () => hinted.get(),
        () => hintInLine(desk)
      ).margin([0, -8]),
      Button(words.done)
        .controlSize('small')
        .testId('player.done')
        .onClick(() => desk.go(INSTALLED))
    )
      .gap(8)
      .align('center')
      .padding([12, 8]),
    fill(
      Dyn(() => {
        const why = shelf.pageTrouble.get();
        if (why?.is === 'computer')
          return scroll(
            atComputer('player.at-computer', why.why, [
              { title: words.app.back, id: 'player.back', run: () => desk.go(INSTALLED) },
            ])
          );
        if (why) {
          return scroll(
            failed({
              id: 'player.trouble',
              title: words.app.failed(name()),
              message: words.app.failedHelp,
              said: why.why,
              actions: [
                { title: words.tryAgain, id: 'player.again', run: () => void shelf.open(id) },
                { title: words.app.back, id: 'player.back', run: () => desk.go(INSTALLED) },
              ],
            })
          );
        }
        const lacks = shelf.lacks.get();
        if (lacks) {
          const again = sameAs(
            shelf.listings.get()?.find((l) => l.id === id),
            shelf.owned.get()?.find((o) => o.id === id)
          );
          return scroll(
            failed({
              id: 'player.lacks',
              title: words.app.failed(name()),
              message: words.app.lacks(lacks),
              stands: false,
              actions: [
                // Its page, as that is where the questions are asked.
                ...(again
                  ? [
                      {
                        title: words.page.again,
                        id: 'player.install',
                        run: () => {
                          desk.go(ABOUT + id);
                          void shelf.get(again);
                        },
                      },
                    ]
                  : []),
                { title: words.app.back, id: 'player.back', run: () => desk.go(INSTALLED) },
              ],
            })
          );
        }
        const unvouched = shelf.unvouched.get();
        if (unvouched) {
          // All of this is what the question came with. What is installed may have changed by now.
          const { name, publisher, subject, again } = unvouched;
          return scroll(
            title(words.asks.open(name)),
            ...(again ? [Text(words.asks.changed).wrap()] : []),
            Text(words.asks.openHelp(publisher)).wrap().testId('player.unvouched'),
            Row(
              Button(words.cancel)
                .role(desk.cancels)
                .testId('player.cancel')
                .onClick(() => desk.go(INSTALLED)),
              Button(words.asks.once)
                .testId('player.once')
                .onClick(() => void shelf.open(id, { subject, remember: false }))
            ).gap(8),
            // Beside the others it does not fit in a narrow window.
            Row(
              Button(words.asks.remember)
                .testId('player.remember')
                .onClick(() => void shelf.open(id, { subject, remember: true }))
            )
          );
        }
        const shown = shelf.page.get();
        if (!shown) {
          const slow = words.app.slow;
          return Column(loading(words.app.starting(name()), { slow, cancel: () => desk.go(INSTALLED) })).padding(20);
        }
        const { url, store } = shown;
        const { remote } = desk.host;
        if (remote) return opened(name(), () => remote.around.openTab(url));
        return webPage(url, { store, id: 'player', name: name(), margin: 16, grow: true });
      }).grow()
    )
  )
    .align('stretch')
    .grow();
}

/** For those who only use appliances: what else there is. */
function build(desk: Desk) {
  return scroll(
    Column(
      title(words.build.title),
      Text(words.build.about).wrap(),
      caption(words.build.first).wrap(),
      Row(
        Button(words.build.on)
          .role('default')
          .testId('build.on')
          .onClick(() => void desk.setWorkspace(true))
      )
    )
      .gap(16)
      .maxWidth(520)
      .align('stretch')
  );
}

/** Which Appliance this is, and whether there is a newer one. Each line stays while another comes and goes. */
function about(desk: Desk, { name, version }: Release) {
  const newer = computed(() => desk.newer.get() !== null);
  return card(
    'settings.about.card',
    Row(
      heading(name).grow(),
      ...(desk.host.newer
        ? [
            // A press while it looks does nothing. Turned off, it would lose the keyboard.
            Button(words.settings.look)
              .controlSize('small')
              .testId('settings.look')
              .onClick(() => void desk.lookForNewer()),
          ]
        : [])
    )
      .gap(8)
      .align('center'),
    // Without a gap of its own, as some of these are not always there.
    Column(
      // To be copied when asking for help.
      caption(words.settings.version(version)).selectable().testId('settings.version'),
      ...(desk.host.newer ? [] : [caption(words.settings.noLook(name)).wrap().margin({ top: 8 })]),
      Show(
        () => newer.get(),
        () =>
          Column(
            Text(() => words.settings.newer(desk.newer.get() ?? '')).wrap(),
            Row(
              Button(words.settings.openDownload)
                .controlSize('small')
                .testId('settings.newer')
                .onClick(() => desk.host.newer!.openPage())
            )
          )
            .gap(8)
            .align('stretch')
            .margin({ top: 8 })
      ),
      Dyn(() => {
        const looked = desk.looked.get();
        if (!looked) return Column();
        const newest = looked !== 'on' && looked.found === 'nothing' && !newer.get();
        const says =
          looked === 'on'
            ? words.settings.looking
            : looked.found === 'unknown'
              ? words.settings.notLooked
              : newest && words.settings.newest(version);
        // One that found a version says nothing more beside it, also once that is taken back.
        if (!says) return Column();
        return Column(
          Text(says).wrap().testId('settings.looked'),
          ...(newest ? [checkedAt(looked.at, 'settings.checked')] : [])
        )
          .gap(4)
          .align('stretch')
          .margin({ top: 8 });
      })
    ).align('stretch')
  );
}

export function settingsPage(desk: Desk): Child {
  const { release } = desk.host;
  const shown = () =>
    Dyn(() => {
      const prefs = desk.prefs.get()!;
      const layout = (together: boolean, name: string, about: string) => {
        const is = prefs.together === together;
        return card(
          `settings.${together ? 'together' : 'apart'}.card`,
          Row(
            heading(name).grow(),
            Button(is ? words.chosen : words.choose)
              .controlSize('small')
              .accessibilityLabel(words.choice(is ? words.chosen : words.choose, name))
              .enabled(() => !is)
              .testId(`settings.${together ? 'together' : 'apart'}`)
              .onClick(() => void desk.setTogether(together))
          )
            .gap(8)
            .align('center'),
          caption(about).wrap()
        );
      };
      return scroll(
        Column(
          title(words.window.settings),
          ...(release ? [about(desk, release)] : []),
          card(
            'settings.workspace.card',
            Row(
              heading(words.workspace).grow(),
              Button(prefs.workspace ? words.settings.turnOff : words.settings.turnOn)
                .controlSize('small')
                .accessibilityLabel(words.settings.workspace(prefs.workspace))
                .testId('settings.workspace')
                .onClick(() => void desk.setWorkspace(!prefs.workspace))
            )
              .gap(8)
              .align('center'),
            caption(prefs.workspace ? words.settings.on : words.settings.off).wrap()
          ),
          ...(prefs.workspace
            ? [
                heading(words.settings.both),
                layout(true, words.settings.together, words.settings.togetherHelp),
                layout(false, words.settings.apart, words.settings.apartHelp),
              ]
            : []),
          card(
            'settings.plugins.card',
            Row(
              heading(words.window.plugins).grow(),
              Button(words.open)
                .controlSize('small')
                .accessibilityLabel(words.settings.openPlugins)
                .testId('settings.plugins')
                .onClick(() => desk.go(PLUGINS))
            )
              .gap(8)
              .align('center'),
            caption(desk.host.plugins.code ? words.settings.plugins : words.plugins.aboutPlain).wrap()
          ),
          ...(desk.host.self ? [ownComments(desk)] : []),
          ...(desk.host.asksChanges
            ? [
                card(
                  'settings.changes.card',
                  Row(
                    heading(words.settings.changes).grow(),
                    Button(prefs.changes ? words.settings.doTurnOff : words.settings.doTurnOn)
                      .controlSize('small')
                      .accessibilityLabel(words.settings.turnChanges(prefs.changes))
                      .testId('settings.changes')
                      .onClick(() => void desk.askChanges())
                  )
                    .gap(8)
                    .align('center'),
                  caption(prefs.changes ? words.settings.changesOn : words.settings.changesOff).wrap()
                ),
              ]
            : []),
          ...(desk.host.openClassic
            ? [
                card(
                  'settings.classic.card',
                  heading(words.settings.classic),
                  caption(words.settings.classicHelp).wrap(),
                  Row(
                    Button(words.settings.openClassic)
                      .controlSize('small')
                      .testId('settings.classic')
                      .onClick(() => desk.openClassic())
                  )
                ),
              ]
            : [])
        )
          .gap(16)
          .maxWidth(560)
          .align('stretch')
      );
    }).grow();
  // From the menu it is a new one, as the look is told of at its top.
  return own('settings', List(() => [desk.lookedFor.get()], shown, String).grow());
}

/** The switch between the two, where one window has both. `thumb`: big enough for one. */
export function switcher(desk: Desk, thumb = false): Child {
  const applets = ['catalogue', 'workspace'] as const;
  return Show(
    () => desk.both.get(),
    () => {
      const row = Row(
        ui.Segmented({
          items: applets.map((applet) => words[applet]),
          selected: () => applets.indexOf(desk.applet.get()),
          a11yLabel: words.window.switch,
          controlSize: thumb ? 'large' : 'regular',
          testId: 'switch',
          grow: true,
          onSelect: (n) => desk.switchTo(applets[n]),
        })
      ).margin([8, 8]);
      // At the bottom, messages would lie on it.
      return thumb ? row.belowToasts() : row;
    }
  ).shrink(0);
}

export const catalogueRows = (desk: Desk): Rows => ({
  items: [
    { key: BROWSE, title: words.home.title, icon: 'home', section: words.catalogue },
    { key: INSTALLED, title: words.installed.title, icon: 'grid', section: words.catalogue },
    ...(desk.shelf.owned.get() ?? [])
      .filter((o) => o.opens)
      .map((o) => ({ key: PLAYER + o.id, title: o.name, icon: 'globe' as const, section: words.installed.myApps })),
  ],
  footer: [
    ...(desk.prefs.get()?.workspace || desk.host.remote
      ? []
      : [{ key: BUILD, title: words.build.title, icon: 'add' as const }]),
    { key: SETTINGS, title: words.window.settings, icon: 'settings' },
  ],
});
