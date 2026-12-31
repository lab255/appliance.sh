import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Banner, BannerPresence } from '@/components/ui/banner';
import { Button } from '@/components/ui/button';
import type { NewerVersionHost } from '@/lib/host';
import { useHost } from '@/providers/host-provider';

/** The version that can be downloaded, where the app itself has no updater. It is looked at again once a minute. */
function useNewerVersion(newerVersion: NewerVersionHost) {
  const { data } = useQuery({
    queryKey: ['newer-version'],
    queryFn: () => newerVersion.get(),
    refetchInterval: 60_000,
    // It is on this computer, so it is there without a network, too.
    networkMode: 'always',
    // Nothing is said of a look that failed.
    retry: false,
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

export function NewerVersionLine() {
  const { newerVersion } = useHost();
  return newerVersion ? <Line newerVersion={newerVersion} /> : null;
}

function Line({ newerVersion }: Props) {
  const version = useNewerVersion(newerVersion);
  if (!version) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <p className="text-sm">Appliance {version} is available</p>
      <DownloadButton newerVersion={newerVersion} />
    </div>
  );
}
