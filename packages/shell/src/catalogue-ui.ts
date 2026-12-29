/** The Catalogue's pages, and Settings. */

import {
  Button,
  Checkbox,
  Column,
  Composite,
  computed,
  Dyn,
  Row,
  Select,
  Show,
  signal,
  Surface,
  Text,
  TextInput,
  type Child,
  type Color,
} from 'aluminium';
import { BROWSE, BUILD, INSTALLED, PLAYER, PLUGINS, SETTINGS } from './applets.ts';
import type { Desk } from './desk.ts';
import { buttons, caption, chip, dealRows, fill, heading, own, scroll, tile, title } from './parts.ts';
import type { Listing, Owned, Question, Tier } from './shelf.ts';
import { details, empty, failed, loading, offline, trouble } from './states.ts';
import { colors } from './tokens.ts';
import { words } from './words.ts';

/** What a publisher's name is worth, as an icon and in words. */
const VOUCHED: Record<Tier, { icon: string; color: Color; says: (publisher: string) => string }> = {
  'first-party': { icon: 'success', color: colors.success, says: () => words.browse.firstParty },
  known: { icon: 'success', color: colors.success, says: (name) => words.browse.by(name, words.browse.known) },
  unknown: { icon: 'warning', color: colors.warning, says: (name) => words.browse.by(name, words.browse.unknown) },
};
const vouched = ({ publisher, tier }: { publisher: string; tier: Tier }) => {
  const { icon, color, says } = VOUCHED[tier];
  return Row(
    Composite('Icon', { icon, size: 12, color }).shrink(0),
    caption(says(publisher)).truncation('end').grow().minWidth(0)
  )
    .gap(4)
    .align('center');
};

const card = (id: string, ...children: Child[]) =>
  Surface(...children)
    .background(colors.groupBackground)
    .borderColor(colors.groupBorder)
    .borderWidth(1)
    .cornerRadius(8)
    .padding(12)
    .gap(8)
    .align('stretch')
    .testId(id);

/** The page at `place`, if it is one of the Catalogue's. `drawn`: the window has no toolbar for the search field. */
export function cataloguePage(desk: Desk, place: string, width: () => number, drawn: boolean): Child {
  const { shelf } = desk;
  if (place.startsWith(PLAYER)) return player(desk, place.slice(PLAYER.length));
  if (place === BUILD) return own('build', build(desk));
  return Dyn(() => {
    const asking = shelf.asking.get();
    if (asking) return own('consent', consent(desk, asking.question));
    return place === INSTALLED ? own('installed', installed(desk)) : own('browse', browse(desk, width, drawn));
  }).grow();
}

/** What a card needs to be read, with the space beside it. */
const CARD = 340;

function browse(desk: Desk, width: () => number, drawn: boolean) {
  const { shelf } = desk;
  const per = computed(() => Math.min(3, Math.max(1, Math.floor(width() / CARD))));
  return scroll(
    ...(drawn
      ? [
          browseHead(
            desk,
            computed(() => per.get() > 1)
          ),
        ]
      : []),
    Dyn(() => {
      const why = shelf.trouble.get();
      if (why) return trouble('browse.trouble', why, words.browse, () => void shelf.refresh(), desk.host.packaged);
      const listings = shelf.listings.get();
      if (!listings) return loading(words.browse.loading, { cancel: () => shelf.stopBrowsing() });
      const old = shelf.stale.get();
      const refused = shelf.refused.get();
      // There is nothing to search in. An old list is told below, as there may be something by now.
      if (!listings.length && !old) {
        return empty({
          id: 'browse.empty',
          icon: 'grid',
          title: words.browse.empty,
          message: words.browse.emptyHelp,
          calm: true,
          actions: [
            {
              title: words.browse.again,
              id: 'browse.again',
              run: () => void shelf.browse(),
              enabled: () => !shelf.looking.get(),
            },
            { title: words.installed.addFile, id: 'browse.file', run: () => desk.go(INSTALLED) },
          ],
        });
      }
      const checked = shelf.checked.get();
      const parts: Child[] = [];
      if (old)
        parts.push(
          offline({
            id: 'browse.offline',
            title: refused ? words.browse.unverified : words.browse.offline,
            message: refused
              ? words.browse.unverifiedOld
              : listings.length
                ? words.browse.offlineHelp
                : words.browse.offlineEmpty,
            checked: checked ? day(checked) : undefined,
            again: () => void shelf.browse(),
            busy: () => shelf.looking.get(),
          })
        );
      if (listings.length) parts.push(narrower(desk, width, old ? null : checked));
      return Column(
        ...parts,
        Dyn(() => {
          const found = shelf.found.get();
          if (!listings.length) return Column();
          if (!found.length) {
            return empty({
              id: 'browse.none',
              icon: 'search',
              title: words.browse.none,
              message: words.browse.noneHelp,
              actions: [{ title: words.browse.showAll, id: 'browse.all', run: () => shelf.showAll() }],
            });
          }
          const rows: Child[] = [];
          for (let n = 0; n < found.length; n += per.get()) {
            const cards: Child[] = found
              .slice(n, n + per.get())
              .map((item) => listing(desk, item).grow().width(0).minWidth(0));
            // Those missing from the last row are as wide as the others, with the padding and border of a card.
            while (cards.length < per.get()) cards.push(Column().grow().width(0).padding(13));
            rows.push(
              Row(...cards)
                .gap(12)
                .align('stretch')
            );
          }
          return Column(...rows)
            .gap(12)
            .align('stretch');
        })
      )
        .gap(16)
        .align('stretch');
    })
  );
}

const day = (when: Date) => when.toLocaleDateString(undefined, { dateStyle: 'long' });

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

/** The categories, side by side where they fit, and when the list was checked. */
function narrower(desk: Desk, width: () => number, checked: Date | null) {
  const { shelf } = desk;
  const all = [words.browse.all, ...shelf.categories.get()];
  const now = () => Math.max(0, all.indexOf(shelf.category.get()));
  const choose = (n: number) => shelf.category.set(n ? all[n] : '');
  // What the page leaves free on both sides, and what the time beside them takes.
  const fits = computed(() => dealRows(all, width() - 40, true).length === 1);
  const beside = computed(() => dealRows(all, width() - 220, true).length === 1);
  const today = checked?.toDateString() === new Date().toDateString();
  return Dyn(() =>
    Row(
      ...(all.length < 2
        ? []
        : fits.get()
          ? [
              Composite('Segmented', { items: all, selected: now, a11yLabel: words.browse.category })
                .onSelect(choose)
                .testId('browse.category'),
            ]
          : [
              Select(all)
                .selected(now)
                .accessibilityLabel(words.browse.category)
                .testId('browse.category')
                .onSelect(choose),
            ]),
      Column().grow(),
      ...(checked && beside.get()
        ? [
            caption(
              today
                ? words.browse.checkedAt(checked.toLocaleTimeString(undefined, { timeStyle: 'short' }))
                : words.browse.checked(day(checked))
            )
              .shrink(0)
              .testId('browse.checked'),
          ]
        : [])
    )
      .gap(12)
      .align('center')
  );
}

function listing(desk: Desk, item: Listing) {
  const { shelf } = desk;
  const have = computed(() => shelf.owned.get()?.find((o) => o.id === item.id));
  const now = (): 'busy' | 'open' | 'have' | 'update' | 'get' => {
    if (shelf.busy.get() === item.source) return 'busy';
    const owned = have.get();
    if (!owned) return 'get';
    if (owned.version !== item.version) return 'update';
    return owned.opens ? 'open' : 'have';
  };
  const label = () =>
    ({
      busy: words.browse.installing,
      open: words.open,
      have: words.browse.installed,
      update: words.browse.update,
      get: words.browse.get,
    })[now()];
  return card(
    `browse.${item.id}`,
    Row(
      tile(item.name),
      Column(
        Row(
          Column(heading(item.name).truncation('end'), vouched(item)).gap(2).align('stretch').grow().minWidth(0),
          Button(label)
            .accessibilityLabel(() => words.choice(label(), item.name))
            .testId(`browse.${item.id}.get`)
            .enabled(() => {
              const is = now();
              return is === 'open' || (['get', 'update'].includes(is) && !shelf.busy.get() && !shelf.stale.get());
            })
            .onClick(() => (now() === 'open' ? desk.go(PLAYER + item.id) : void shelf.install(item.source)))
        )
          .gap(8)
          .align('start'),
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
  );
}

function installed(desk: Desk) {
  const { shelf } = desk;
  const file = signal('');
  const add = () => file.peek().trim() && void shelf.install(file.peek().trim());
  return scroll(
    title(words.installed.title),
    Dyn(() => {
      const why = shelf.ownTrouble.get();
      if (why)
        return trouble(
          'installed.trouble',
          why,
          { ...words.installed, unavailable: words.browse.unavailable, unavailableHelp: words.browse.unavailableHelp },
          () => void shelf.list(),
          desk.host.packaged
        );
      const all = shelf.owned.get();
      if (!all) return loading(words.installed.loading, { cancel: () => shelf.stopListing() });
      if (!all.length) {
        return empty({
          id: 'installed.empty',
          icon: 'download',
          title: words.installed.empty,
          message: words.installed.emptyHelp,
          actions: [{ title: words.installed.browse, id: 'installed.browse', run: () => desk.go(BROWSE) }],
        });
      }
      return Column(...all.map((item) => ownedCard(desk, item)))
        .gap(12)
        .align('stretch');
    }),
    Column(
      heading(words.installed.addFile),
      Row(
        TextInput()
          .bind(file)
          .placeholder(words.installed.fileExample)
          .accessibilityLabel(words.installed.file)
          .testId('installed.file')
          .onSubmit(add)
          .grow(),
        Button(() =>
          shelf.busy.get() && shelf.busy.get() === file.get().trim()
            ? words.installed.installing
            : words.installed.install
        )
          .testId('installed.add')
          .enabled(() => file.get().trim() !== '' && !shelf.busy.get())
          .onClick(add)
      ).gap(8),
      caption(words.installed.fileHelp).wrap()
    )
      .gap(8)
      .align('stretch')
  );
}

function ownedCard(desk: Desk, item: Owned) {
  const { shelf } = desk;
  const free = () => !shelf.busy.get();
  const small = (title: string, id: string, run: () => void) => ({
    title,
    draw: () =>
      Button(title)
        .controlSize('small')
        .accessibilityLabel(words.does(title, item.name))
        .testId(`installed.${item.id}.${id}`)
        .enabled(free)
        .onClick(run),
  });
  const ways = [
    ...(item.opens ? [small(words.open, 'open', () => desk.go(PLAYER + item.id))] : []),
    ...(item.running ? [small(words.stop, 'stop', () => void shelf.stop(item.id))] : []),
    small(words.installed.uninstall, 'uninstall', () => shelf.uninstall(item)),
  ];
  const exit = item.trouble?.exit;
  return card(
    `installed.${item.id}`,
    Row(
      heading(item.name).truncation('end').grow().minWidth(0),
      chip(() => (item.trouble ? 'failed' : item.running ? 'running' : 'stopped'), item.name, {
        id: `installed.${item.id}.state`,
      })
    )
      .gap(8)
      .align('center'),
    ...(item.trouble ? [Text(words.app.itself).wrap()] : []),
    caption(words.installed.facts(item.version, item.publisher, item.opens)).wrap(),
    exit
      ? details(`installed.${item.id}`, words.app.exit(exit), (more) => buttons([...ways, more], true), item.name)
      : buttons(ways, true)
  );
}

/** What has to be known and agreed to, before anything is installed. */
function consent(desk: Desk, question: Question) {
  const { shelf } = desk;
  const cancel = Button(words.cancel)
    .role('cancel')
    .testId('consent.cancel')
    .onClick(() => shelf.asking.set(null));
  const agree = (label: string, run: () => void) =>
    Button(() => (shelf.busy.get() ? words.asks.installing : label))
      .testId('consent.agree')
      .enabled(() => !shelf.busy.get())
      .onClick(run);
  if (question.about === 'publisher') {
    return scroll(
      title(words.asks.unknown(question.name)),
      Text(words.asks.unknownHelp(question.publisher, question.signed)).wrap(),
      Row(
        cancel,
        agree(words.asks.anyway, () => shelf.agree())
      ).gap(8)
    );
  }
  const chosen = new Map(question.needs.map((need) => [need.id, signal(need.required)]));
  const list = (needs: Question & { about: 'needs' }, required: boolean) =>
    needs.needs.filter((need) => need.required === required);
  const must = list(question, true);
  const may = list(question, false);
  return scroll(
    title(words.asks.needs(question.name)),
    ...(must.length ? [Column(...must.map((need) => Text(words.asks.need(need.text)).wrap())).gap(6)] : []),
    ...(may.length
      ? [
          Column(
            caption(words.asks.without),
            ...may.map((need) => Checkbox(need.text).bind(chosen.get(need.id)!).testId(`consent.${need.id}`))
          ).gap(6),
        ]
      : []),
    caption(words.asks.nothingElse).wrap(),
    Row(
      cancel,
      agree(words.asks.allow, () =>
        shelf.agree(question.needs.filter((need) => chosen.get(need.id)!.peek()).map((need) => need.id))
      ).role('default')
    ).gap(8)
  );
}

/** An installed appliance, in use. */
function player(desk: Desk, id: string) {
  const { shelf } = desk;
  const name = () => shelf.owned.get()?.find((o) => o.id === id)?.name ?? id;
  return Column(
    Row(
      heading(name).truncation('end').grow().minWidth(0),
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
        const said = shelf.pageTrouble.get();
        if (said) {
          return scroll(
            failed({
              id: 'player.trouble',
              title: words.app.failed(name()),
              message: words.app.failedHelp,
              said,
              actions: [
                { title: words.tryAgain, id: 'player.again', run: () => void shelf.open(id) },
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
                .role('cancel')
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
        const url = shelf.page.get();
        if (!url) {
          const slow = words.app.slow;
          return Column(loading(words.app.starting(name()), { slow, cancel: () => desk.go(INSTALLED) })).padding(20);
        }
        return Composite('WebView', { url }).grow().alignSelf('stretch');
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

export function settingsPage(desk: Desk): Child {
  return own(
    'settings',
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
          )
        )
          .gap(16)
          .maxWidth(560)
          .align('stretch')
      );
    }).grow()
  );
}

/** The switch between the two, where one window has both. `thumb`: big enough for one. */
export function switcher(desk: Desk, thumb = false): Child {
  const applets = ['catalogue', 'workspace'] as const;
  return Show(
    () => desk.both.get(),
    () =>
      Row(
        Composite('Segmented', {
          items: applets.map((applet) => words[applet]),
          selected: () => applets.indexOf(desk.applet.get()),
          a11yLabel: words.window.switch,
          controlSize: thumb ? 'Large' : 'Regular',
        })
          .onSelect((n) => desk.switchTo(applets[n]))
          .testId('switch')
          .grow()
      ).padding([8, 8])
  ).shrink(0);
}

export const catalogueRows = (desk: Desk) => ({
  items: [
    { key: BROWSE, title: words.browse.row, icon: 'search', section: words.catalogue },
    { key: INSTALLED, title: words.installed.title, icon: 'grid', section: words.catalogue },
    ...(desk.shelf.owned.get() ?? [])
      .filter((o) => o.opens)
      .map((o) => ({ key: PLAYER + o.id, title: o.name, icon: 'globe', section: words.installed.myApps })),
  ],
  footer: [
    ...(desk.prefs.get()?.workspace ? [] : [{ key: BUILD, title: words.build.title, icon: 'add' }]),
    { key: SETTINGS, title: words.window.settings, icon: 'settings' },
  ],
});
