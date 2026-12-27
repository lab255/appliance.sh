import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Banner, BannerPresence } from '@/components/ui/banner';
import { errorText } from '@/components/friendly-error';
import { RefetchButton } from '@/components/refetch-button';

/**
 * Says why the list of servers can't be read, or that a damaged settings file
 * was set aside. Without it the app would look like one that has no servers.
 */
export function HostConfigBanner({
  unavailable,
  refreshError,
  notice,
}: {
  unavailable: unknown;
  refreshError: unknown;
  notice?: string;
}) {
  const [hidden, setHidden] = React.useState<string>();
  return (
    <BannerPresence>
      {unavailable ? (
        <ReadErrorBanner key="unavailable" title="Your servers can’t be shown" reason={errorText(unavailable)} />
      ) : refreshError ? (
        <ReadErrorBanner
          key="refresh"
          title="Your servers couldn’t be read again, so this list may be out of date"
          reason={errorText(refreshError)}
        />
      ) : notice && notice !== hidden ? (
        <Banner
          key="notice"
          tone="warning"
          role="alert"
          className="mb-4 [overflow-wrap:anywhere]"
          onDismiss={() => setHidden(notice)}
        >
          {notice}. Your servers were loaded again from your saved logins. Other settings are back to their defaults.
        </Banner>
      ) : null}
    </BannerPresence>
  );
}

function ReadErrorBanner({ title, reason }: { title: string; reason: string }) {
  const queryClient = useQueryClient();
  return (
    <Banner
      tone="error"
      role="alert"
      title={title}
      className="mb-4 [overflow-wrap:anywhere]"
      action={
        // The app mode is from the same files.
        <RefetchButton
          variant="outline"
          size="sm"
          onRefetch={() => queryClient.invalidateQueries({ queryKey: ['host'] })}
        >
          Retry
        </RefetchButton>
      }
    >
      {reason}
    </Banner>
  );
}
