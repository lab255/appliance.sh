import * as React from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { Banner, BannerPresence } from '@/components/ui/banner';
import { Button } from '@/components/ui/button';
import type { NewerVersionHost } from '@/lib/host';
import { afterPendingPaint } from '@/lib/paint-pending';
import { useHost } from '@/providers/host-provider';

const KEY = ['newer-version'];
/** The version that can be downloaded, where the app itself has no updater. It is looked at again once a minute. */
function useNewerVersion(newerVersion: NewerVersionHost) {
  const { data } = useQuery({
    queryKey: KEY,
    queryFn: () => newerVersion.get(),
    refetchInterval: 60_000,
    // It is on this computer, so it is there without a network, too.
    networkMode: 'always',
    retry: false,
  });
  return data ?? null;
}

/** The look that a person asked for: it goes on, or when the last one ended and what it found. The window's, also after leaving Settings. */
type Looked = 'on' | { at: number; found: 'newer' | 'nothing' | 'unknown' };
const LOOKED = ['newer-version-looked'];
function useLooked() {
  const { data } = useQuery<Looked | null>({
    queryKey: LOOKED,
    queryFn: skipToken,
    staleTime: Infinity,
    gcTime: Infinity,
  });
  return data ?? null;
}

type Props = { newerVersion: NewerVersionHost };

function DownloadButton({ newerVersion }: Props) {
  const [failed, setFailed] = React.useState(false);
  const open = () => {
    setFailed(false);
    newerVersion.openDownloadPage().catch((error) => {
      console.error('[newer-version] the download page did not open', error);
      setFailed(true);
    });
  };
  return (
    <>
      <Button variant="outline" size="sm" onClick={open}>
        Open the download page
      </Button>
      <span role="status" className="text-xs empty:hidden">
        {failed ? 'It did not open. Go to www.appliance.sh/download.' : null}
      </span>
    </>
  );
}

/** Closed, it is there again in the next window, or for the next version. Settings says it, too. */
export function NewerVersionBanner() {
  const { newerVersion } = useHost();
  return newerVersion ? <Above newerVersion={newerVersion} /> : null;
}

function Above({ newerVersion }: Props) {
  const version = useNewerVersion(newerVersion);
  const [closed, setClosed] = React.useState<string | null>(null);
  return (
    <BannerPresence>
      {version && version !== closed ? (
        <Banner
          key="newer-version"
          role="status"
          className="mb-4 items-center"
          action={<DownloadButton newerVersion={newerVersion} />}
          onDismiss={() => setClosed(version)}
        >
          Appliance {version} is available
        </Banner>
      ) : null}
    </BannerPresence>
  );
}

/** For Settings: a way to look now, and how that ended. */
export function NewerVersionCheck() {
  const { newerVersion } = useHost();
  return newerVersion ? <Check newerVersion={newerVersion} /> : null;
}

const checkedAt = (at: number) => {
  const when = new Date(at);
  return when.toDateString() === new Date().toDateString()
    ? `Checked at ${when.toLocaleTimeString(undefined, { timeStyle: 'short' })}`
    : `Checked ${when.toLocaleDateString(undefined, { dateStyle: 'long' })}`;
};

function Check({ newerVersion }: Props) {
  const version = useNewerVersion(newerVersion);
  const looked = useLooked();
  const client = useQueryClient();
  const check = async () => {
    if (client.getQueryData(LOOKED) === 'on') return;
    client.setQueryData<Looked>(LOOKED, 'on');
    await afterPendingPaint();
    try {
      const found = await newerVersion.look();
      // What was read while it looked is older than what it found.
      await client.cancelQueries({ queryKey: KEY });
      client.setQueryData(KEY, found);
      client.setQueryData<Looked>(LOOKED, { at: Date.now(), found: found ? 'newer' : 'nothing' });
    } catch (error) {
      console.error('[newer-version] it could not look', error);
      client.setQueryData<Looked>(LOOKED, { at: Date.now(), found: 'unknown' });
    }
  };
  return (
    <div className="mt-3 space-y-3">
      <div role="status" className="space-y-1 text-sm empty:hidden">
        {version ? <p>Appliance {version} is available</p> : null}
        {looked === 'on' ? (
          <p>Checking for updates…</p>
        ) : looked?.found === 'unknown' ? (
          <p>Appliance couldn’t check for updates. Make sure you’re online, then check again.</p>
        ) : looked?.found === 'nothing' && !version ? (
          <>
            <p>Appliance {__APPLIANCE_VERSION__} is up to date</p>
            <p className="text-xs text-[var(--color-muted-foreground)]">{checkedAt(looked.at)}</p>
          </>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {/* Not disabled while it looks, as it would lose the keyboard. */}
        <Button variant="outline" size="sm" aria-disabled={looked === 'on'} onClick={check}>
          Check for updates
        </Button>
        {version ? <DownloadButton newerVersion={newerVersion} /> : null}
      </div>
    </div>
  );
}
