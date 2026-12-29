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
} from 'aluminium';
import { BROWSE, BUILD, INSTALLED, PLAYER, PLUGINS, SETTINGS, TITLES } from './applets.ts';
import type { Desk } from './desk.ts';
import { caption, fill, heading, own, scroll, title } from './parts.ts';
import type { Listing, Owned, Question, Tier } from './shelf.ts';
import { colors } from './tokens.ts';

/** What a publisher's name is worth. */
const VOUCHED: Record<Tier, string> = {
  'first-party': 'By Appliance',
  known: 'Known publisher',
  unknown: 'Unknown publisher',
};

const card = (id: string, ...children: Child[]) =>
  Surface(...children)
    .background(colors.groupBackground)
    .borderColor(colors.groupBorder)
    .borderWidth(1)
    .cornerRadius(8)
    .padding(14)
    .gap(8)
    .align('stretch')
    .testId(id);

/** The page at `place`, if it is one of the Catalogue's. */
export function cataloguePage(desk: Desk, place: string, width: () => number): Child {
  const { shelf } = desk;
  if (place.startsWith(PLAYER)) return player(desk, place.slice(PLAYER.length));
  if (place === BUILD) return own('build', build(desk));
  return Dyn(() => {
    const asking = shelf.asking.get();
    if (asking) return own('consent', consent(desk, asking.question));
    return place === INSTALLED ? own('installed', installed(desk)) : own('browse', browse(desk, width));
  }).grow();
}

function browse(desk: Desk, width: () => number) {
  const { shelf } = desk;
  const wide = computed(() => width() >= 640);
  return scroll(
    title('Catalogue'),
    Dyn(() => {
      const trouble = shelf.trouble.get();
      if (trouble) {
        return Column(
          Composite('Banner', {
            severity: 'Warning',
            title: 'The Catalogue can’t be shown',
            message: `${trouble}. What you have installed still works.`,
            action: 'Try Again',
          }).onInvoke(() => void shelf.refresh())
        ).align('stretch');
      }
      if (!shelf.listings.get()) return caption('Looking for apps…');
      const categories = shelf.categories.get();
      const all = ['All', ...categories];
      const parts: Child[] = [
        Row(
          TextInput()
            .bind(shelf.query)
            .placeholder('Search')
            .accessibilityLabel('Search the Catalogue')
            .testId('browse.search')
            .grow(),
          ...(categories.length
            ? [
                Select(all)
                  .selected(() => Math.max(0, all.indexOf(shelf.category.get())))
                  .accessibilityLabel('Category')
                  .testId('browse.category')
                  .onSelect((n) => shelf.category.set(n ? all[n] : '')),
              ]
            : [])
        ).gap(8),
      ];
      if (shelf.stale.get()) {
        parts.push(
          caption('This list is from a while ago. Nothing can be installed from it until a new one can be read.').wrap()
        );
      }
      return Column(
        ...parts,
        Dyn(() => {
          const found = shelf.found.get();
          if (!found.length) return caption('Nothing matches.');
          const per = wide.get() ? 2 : 1;
          const rows: Child[] = [];
          for (let n = 0; n < found.length; n += per) {
            const cards: Child[] = found.slice(n, n + per).map((l) => listing(desk, l).grow().width(0).minWidth(0));
            // An odd one out is as wide as the others, with the padding and border of a card.
            if (cards.length < per) cards.push(Column().grow().width(0).padding(15));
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
  const label = () => ({ busy: 'Installing…', open: 'Open', have: 'Installed', update: 'Update', get: 'Get' })[now()];
  return card(
    `browse.${item.id}`,
    Row(
      heading(item.name).truncation('end').grow().minWidth(0),
      Button(label)
        .controlSize('small')
        .accessibilityLabel(() => `${label()}: ${item.name}`)
        .testId(`browse.${item.id}.get`)
        .enabled(() => {
          const is = now();
          return is === 'open' || (['get', 'update'].includes(is) && !shelf.busy.get() && !shelf.stale.get());
        })
        .onClick(() => (now() === 'open' ? desk.go(PLAYER + item.id) : void shelf.install(item.source)))
    )
      .gap(8)
      .align('center'),
    Text(item.about).wrap().lineLimit(3).truncation('end'),
    caption(`${item.publisher} · ${VOUCHED[item.tier]} · ${item.version} · ${item.license}`)
      .color(item.tier === 'unknown' ? colors.warning : colors.secondaryLabel)
      .wrap()
  );
}

function installed(desk: Desk) {
  const { shelf } = desk;
  const file = signal('');
  const add = () => file.peek().trim() && void shelf.install(file.peek().trim());
  return scroll(
    title('Installed'),
    Dyn(() => {
      const trouble = shelf.ownTrouble.get();
      if (trouble) return Text(`What is installed can’t be listed: ${trouble}`).color(colors.danger).wrap();
      const all = shelf.owned.get();
      if (!all) return caption('Looking for what is installed…');
      if (!all.length) {
        return Column(
          Text('Nothing yet. What you get from the Catalogue is here.').color(colors.secondaryLabel).wrap(),
          Row(
            Button('Browse the Catalogue')
              .testId('installed.browse')
              .onClick(() => desk.go(BROWSE))
          )
        ).gap(12);
      }
      return Column(...all.map((item) => ownedCard(desk, item)))
        .gap(12)
        .align('stretch');
    }),
    Column(
      heading('Add from a File'),
      Row(
        TextInput()
          .bind(file)
          .placeholder('/Users/you/Downloads/journal.appliance.zip')
          .accessibilityLabel('Path of an app file')
          .testId('installed.file')
          .onSubmit(add)
          .grow(),
        Button(() => (shelf.busy.get() && shelf.busy.get() === file.get().trim() ? 'Installing…' : 'Install'))
          .testId('installed.add')
          .enabled(() => file.get().trim() !== '' && !shelf.busy.get())
          .onClick(add)
      ).gap(8),
      caption('An app file (.appliance.zip) that someone gave you, or that you packaged yourself.').wrap()
    )
      .gap(8)
      .align('stretch')
  );
}

function ownedCard(desk: Desk, item: Owned) {
  const { shelf } = desk;
  const free = () => !shelf.busy.get();
  const small = (label: string, id: string, run: () => void) =>
    Button(label)
      .controlSize('small')
      .accessibilityLabel(`${label.replace('…', '')} ${item.name}`)
      .testId(`installed.${item.id}.${id}`)
      .enabled(free)
      .onClick(run);
  return card(
    `installed.${item.id}`,
    Row(
      heading(item.name).truncation('end').grow().minWidth(0),
      caption(item.trouble ?? (item.running ? 'Running' : 'Stopped')).color(
        item.trouble ? colors.danger : item.running ? colors.success : colors.secondaryLabel
      )
    )
      .gap(8)
      .align('center'),
    caption(
      `${item.version} · ${item.publisher}${item.opens ? '' : ' · Works in the background, with no page'}`
    ).wrap(),
    Row(
      ...(item.opens ? [small('Open', 'open', () => desk.go(PLAYER + item.id))] : []),
      ...(item.running ? [small('Stop', 'stop', () => void shelf.stop(item.id))] : []),
      small('Uninstall…', 'uninstall', () => shelf.uninstall(item))
    ).gap(8)
  );
}

/** What has to be known and agreed to, before anything is installed. */
function consent(desk: Desk, question: Question) {
  const { shelf } = desk;
  const cancel = Button('Cancel')
    .role('cancel')
    .testId('consent.cancel')
    .onClick(() => shelf.asking.set(null));
  const agree = (label: string, run: () => void) =>
    Button(() => (shelf.busy.get() ? 'Installing…' : label))
      .testId('consent.agree')
      .enabled(() => !shelf.busy.get())
      .onClick(run);
  if (question.about === 'publisher') {
    return scroll(
      title(`Install ${question.name} from an unknown publisher?`),
      Text(
        `It says it is by “${question.publisher}”, but ${
          question.signed ? 'nobody vouches for them' : 'it isn’t signed, so that can’t be checked'
        }. It runs apart from this computer’s own files. Install it only if you know where it came from.`
      ).wrap(),
      Row(
        cancel,
        agree('Install Anyway', () => shelf.agree())
      ).gap(8)
    );
  }
  const chosen = new Map(question.needs.map((need) => [need.id, signal(need.required)]));
  const list = (needs: Question & { about: 'needs' }, required: boolean) =>
    needs.needs.filter((need) => need.required === required);
  const must = list(question, true);
  const may = list(question, false);
  return scroll(
    title(`${question.name} asks to`),
    ...(must.length ? [Column(...must.map((need) => Text(`• ${need.text}`).wrap())).gap(6)] : []),
    ...(may.length
      ? [
          Column(
            caption('It also works without these:'),
            ...may.map((need) => Checkbox(need.text).bind(chosen.get(need.id)!).testId(`consent.${need.id}`))
          ).gap(6),
        ]
      : []),
    caption('It can do nothing else outside its own machine.').wrap(),
    Row(
      cancel,
      agree('Allow and Install', () =>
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
      Button('Done')
        .controlSize('small')
        .testId('player.done')
        .onClick(() => desk.go(INSTALLED))
    )
      .gap(8)
      .align('center')
      .padding([12, 8]),
    fill(
      Dyn(() => {
        const trouble = shelf.pageTrouble.get();
        if (trouble) {
          return Column(
            Text(`It did not open: ${trouble}`).color(colors.danger).wrap().testId('player.trouble'),
            Row(Button('Try Again').onClick(() => void shelf.open(id)))
          )
            .gap(12)
            .padding(20);
        }
        const unvouched = shelf.unvouched.get();
        if (unvouched) {
          // All of this is what the question came with. What is installed may have changed by now.
          const { name, publisher, subject, again } = unvouched;
          return scroll(
            title(`Open ${name} from an unknown publisher?`),
            ...(again ? [Text('It changed after you were asked, so this is a new question.').wrap()] : []),
            Text(
              `It says it is by “${publisher}”, but nobody vouches for them now. It runs apart from this computer’s own files. Open it only if you know where it came from.`
            )
              .wrap()
              .testId('player.unvouched'),
            Row(
              Button('Cancel')
                .role('cancel')
                .testId('player.cancel')
                .onClick(() => desk.go(INSTALLED)),
              Button('Open Once')
                .testId('player.once')
                .onClick(() => void shelf.open(id, { subject, remember: false }))
            ).gap(8),
            // Beside the others it does not fit in a narrow window.
            Row(
              Button('Open and Remember for 30 Days')
                .testId('player.remember')
                .onClick(() => void shelf.open(id, { subject, remember: true }))
            )
          );
        }
        const url = shelf.page.get();
        if (!url) return Column(caption(() => `Starting ${name()}…`)).padding(20);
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
      title('Build Your Own'),
      Text(
        'The Workspace is where projects are made. Each one gets a place for its code, a terminal, a board of buttons and cards, and agents that can work on it. You can also change Appliance itself there.'
      ).wrap(),
      caption(
        'Your first one sets up a machine for building, which downloads tools and takes a few minutes. Apps you installed are not affected.'
      ).wrap(),
      Row(
        Button('Turn On the Workspace')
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
            Button(is ? 'Chosen' : 'Choose')
              .controlSize('small')
              .accessibilityLabel(`${is ? 'Chosen' : 'Choose'}: ${name}`)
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
          title('Settings'),
          card(
            'settings.workspace.card',
            Row(
              heading('Workspace').grow(),
              Button(prefs.workspace ? 'Turn Off' : 'Turn On')
                .controlSize('small')
                .accessibilityLabel(`${prefs.workspace ? 'Turn off' : 'Turn on'} the Workspace`)
                .testId('settings.workspace')
                .onClick(() => void desk.setWorkspace(!prefs.workspace))
            )
              .gap(8)
              .align('center'),
            caption(
              prefs.workspace
                ? 'You build projects as well as use apps. Turning this off hides the Workspace and deletes nothing.'
                : 'For building projects. You don’t need it to use apps.'
            ).wrap()
          ),
          ...(prefs.workspace
            ? [
                heading('Catalogue and Workspace'),
                layout(true, 'Together', 'One window, with a switch between them.'),
                layout(
                  false,
                  'Apart',
                  'A window each. Changing back to one closes the other window, and what runs in it stops.'
                ),
              ]
            : []),
          card(
            'settings.plugins.card',
            Row(
              heading('Plugins').grow(),
              Button('Open')
                .controlSize('small')
                .accessibilityLabel('Open Plugins')
                .testId('settings.plugins')
                .onClick(() => desk.go(PLUGINS))
            )
              .gap(8)
              .align('center'),
            caption(
              desk.host.plugins.code
                ? 'Change Appliance itself: add pages, commands and more.'
                : 'Add buttons and cards for your projects, and agents.'
            ).wrap()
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
          items: applets.map((applet) => TITLES[applet]),
          selected: () => applets.indexOf(desk.applet.get()),
          a11yLabel: 'Catalogue or Workspace',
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
    { key: BROWSE, title: 'Browse', icon: 'search', section: 'Catalogue' },
    { key: INSTALLED, title: 'Installed', icon: 'grid', section: 'Catalogue' },
    ...(desk.shelf.owned.get() ?? [])
      .filter((o) => o.opens)
      .map((o) => ({ key: PLAYER + o.id, title: o.name, icon: 'globe', section: 'My Apps' })),
  ],
  footer: [
    ...(desk.prefs.get()?.workspace ? [] : [{ key: BUILD, title: 'Build Your Own', icon: 'add' }]),
    { key: SETTINGS, title: 'Settings', icon: 'settings' },
  ],
});
