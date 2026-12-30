/** What a page in a browser shows of its connection: how it gets in, and why it is not in. */

import { Button, Column, Composite, computed, Dyn, Row, Surface, type Child } from 'aluminium';
import type { Connection, Over, Stand } from './connection.ts';
import { caption, card, fill, heading, own, scroll, title } from './parts.ts';
import { banner, empty, loading, type Way } from './states.ts';
import { words } from './words.ts';

/** After so many tries it is said that there is no connection. Most are back at once. */
const TRIES = 2;

/** Whether this page is let in, so that there is something to show. */
const isIn = (stand: Stand): boolean => stand.is === 'in' || (stand.is === 'lost' && stand.was);

const OVER: Record<Over, { title: string; help: string; again?: string }> = words.remote.over;
const ICONS: Partial<Record<Over, string>> = { stale: 'refresh', elsewhere: 'grid' };

/** What the person can do about it. Nothing starts by itself: another tab or somebody at the computer may have ended it. */
function ways(remote: Connection, why: Over): Way[] {
  const { again } = OVER[why];
  if (!again) return [];
  const run = why === 'stale' ? () => location.reload() : () => remote.again(why === 'other-account');
  return [{ title: again, id: 'remote.again', run }];
}

/** All there is in the window before the page is in, and once it is out. */
const threshold = (remote: Connection): Child =>
  own(
    'remote',
    fill(
      Dyn(() => {
        const middle = (child: Child) => Column(child).justify('center').align('center').padding(20).grow();
        const now = remote.stand.get();
        if (now.is === 'over') {
          const { title, help } = OVER[now.why];
          const icon = ICONS[now.why] ?? 'lock';
          return middle(
            empty({ id: 'remote.over', icon, title, message: help, page: true, actions: ways(remote, now.why) })
          );
        }
        if (now.is === 'waiting') {
          const code = title(now.code)
            .selectable()
            .accessibilityLabel(words.remote.code(now.code))
            .testId('remote.code');
          const { waiting, waitingHelp } = words.remote;
          return middle(
            empty({
              id: 'remote.waiting',
              icon: 'lock',
              title: waiting,
              message: waitingHelp,
              more: [code],
              page: true,
            })
          );
        }
        if (now.is === 'lost' && now.tries >= TRIES) {
          const { lost, lostHelp } = words.remote;
          return middle(empty({ id: 'remote.lost', icon: 'warning', title: lost, message: lostHelp, page: true }));
        }
        return middle(loading(now.is === 'leaving' ? words.remote.leaving : words.remote.joining));
      }).grow()
    )
  );

/** Above everything else, while the page is in. */
const remoteBanner = (remote: Connection) =>
  Dyn(() => {
    const now = remote.stand.get();
    const { lost, lostHelp, endsUnused, endsLast, stay } = words.remote;
    if (now.is === 'lost' && now.was && now.tries >= TRIES)
      return Column(banner('offline', { id: 'remote.lost', title: lost, message: lostHelp })).padding([12, 6]);
    if (now.is !== 'in' || !now.ending) return Column();
    // Any call will do. This one changes nothing.
    const keep = {
      title: stay,
      id: 'remote.stay',
      run: () => void remote.call('catalogue.installed', {}).catch(() => undefined),
    };
    return Column(
      banner(
        'note',
        now.ending === 'last'
          ? { id: 'remote.ending', message: endsLast }
          : { id: 'remote.ending', message: endsUnused, actions: [keep] }
      )
    ).padding([12, 6]);
  });

/** The window of a page: `all` there is, once it is in. */
export function guarded(remote: Connection, all: () => Child): Child {
  const now = computed(() => isIn(remote.stand.get()));
  const page = Dyn(() => (now.get() ? all() : threshold(remote)));
  return Surface(remoteBanner(remote).shrink(0), page.grow()).align('stretch').grow();
}

/** Settings, of which a browser has only its own. */
export const remoteSettings = (remote: Connection): Child =>
  own(
    'settings',
    scroll(
      Column(
        title(words.window.settings),
        card(
          'settings.browser.card',
          Row(
            heading(words.remote.browser).grow(),
            Button(words.remote.signOut)
              .controlSize('small')
              .testId('settings.sign-out')
              .onClick(() => void remote.call('session.end', {}).catch(() => undefined))
          )
            .gap(8)
            .align('center'),
          Dyn(() => {
            const now = remote.stand.get();
            const until = now.is === 'in' ? now.endsAt.toLocaleTimeString(undefined, { timeStyle: 'short' }) : null;
            return until ? caption(words.remote.until(until)).wrap() : Column();
          })
        ),
        Row(
          Composite('Icon', { icon: 'info', size: 14, color: { token: 'SecondaryLabel' } }).shrink(0),
          caption(words.remote.onComputer).wrap().grow().width(0).minWidth(0)
        )
          .gap(8)
          .align('start')
      )
        .gap(16)
        .maxWidth(560)
        .align('stretch')
    )
  );

/** An app that is open has a tab of its own. */
export const opened = (name: string, open: () => void): Child =>
  scroll(
    empty({
      id: 'player.opened',
      icon: 'globe',
      title: words.remote.opened(name),
      message: words.remote.openedHelp,
      actions: [{ title: words.remote.open(name), id: 'player.open', run: open }],
    })
  );
