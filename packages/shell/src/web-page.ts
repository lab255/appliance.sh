/** A web page inside Appliance: a project's, or an installed app's own. */

import { batch, Column, Dyn, signal, ui, type LoadFailure } from 'aluminium';
import { withWhy } from './failures.ts';
import { tell } from './parts.ts';
import { banner } from './states.ts';
import { words } from './words.ts';

/** Where a page is that has no name of its own, and so the same cookies as others there: see desktop-pages.ts. */
export const sharesCookies = (url: string) => /^http:\/\/(\[::1\]|127\.0\.0\.1):/.test(url);

/**
 * It says why a page did not load, in its place. One that was there stays, below the
 * reason: what failed is where a link of it led. `id`: for tests. `margin`: around the reason.
 */
export function webPage(
  url: string,
  { id, name, margin = 0, ...size }: { id: string; name: string; margin?: number; grow?: boolean; height?: number }
) {
  const missed = signal<LoadFailure | null>(null);
  const there = signal(false);
  const page = ui.WebView.handle();
  const again = () =>
    batch(() => {
      missed.set(null);
      page.reload();
    });
  return Column(
    Dyn(() => {
      const failure = missed.get();
      if (!failure) return Column();
      return Column(
        banner('failed', {
          id: `${id}.problem`,
          title: words.web.failed,
          message: words.web.why[failure.reason],
          // Without what the page is asked with: that can be a secret.
          said: `${failure.url.split(/[?#]/)[0]}\n${failure.detail}`,
          actions: [{ title: words.tryAgain, id: `${id}.again`, run: again }],
          ...(there.peek() ? { close: () => missed.set(null) } : {}),
        })
      )
        .padding(margin)
        .margin({ bottom: there.peek() && !margin ? 8 : 0 })
        .align('stretch');
    }).shrink(0),
    ui.WebView({
      url,
      handle: page,
      hidden: () => !!missed.get() && !there.get(),
      onDownload: () => 'refuse',
      onNavigate: () =>
        batch(() => {
          missed.set(null);
          there.set(true);
        }),
      onLoadFailed: (failure) => {
        batch(() => {
          // The one that was there is gone too, and what is left is blank.
          if (failure.reason === 'processEnded') there.set(false);
          missed.set(failure);
        });
        tell(withWhy(words.web.failedIn(name), words.web.why[failure.reason]));
      },
      alignSelf: 'stretch',
      ...size,
    })
  )
    .align('stretch')
    .alignSelf('stretch')
    .grow(size.grow ? 1 : 0);
}
