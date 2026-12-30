import { paintPending } from '@/lib/paint-pending';
import { HoverGlide } from '@appliance.sh/ui';
import * as React from 'react';
import { FolderOpen, Grid2X2, Loader2, Search } from 'lucide-react';
import { useNavigate } from 'react-router';
import {
  localMachineLabel,
  type EntitlementGrantPrompt,
  type InstallAnswers,
  type InstalledRuntimeApp,
  type RuntimeOpenAnswer,
  type RuntimeOpenQuestion,
} from '@/lib/host';
import { Banner, BannerPresence } from '@/components/ui/banner';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { PageHeader, PageShell } from '@/components/ui/page-shell';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { useToast } from '@/components/ui/toast';
import { Tag } from '@/components/ui/tag';
import { useCurrentWorkspace } from '@/components/layout/workspace-switcher';
import {
  errorMessage,
  parseUnknownPublisherError,
  parseEntitlementGrantError,
  promptForOpening,
  installAgreed,
  yesTo,
  type UnknownPublisherPrompt,
} from '@/lib/installed-apps';
import { useHost } from '@/providers/host-provider';
import { clearAppStopStart, recordAppStopStart } from '@/lib/app-window';
import { UnknownPublisherDialog } from './unknown-publisher-dialog';
import { GrantDialog } from './grant-dialog';

type PendingWarning =
  | { kind: 'publisher'; action: 'install'; source: string; prompt: UnknownPublisherPrompt; changed: boolean }
  | { kind: 'publisher'; action: 'open'; app: InstalledRuntimeApp; question: RuntimeOpenQuestion; changed: boolean }
  /** `agreed`: what was, about this file. */
  | { kind: 'grant'; source: string; prompt: EntitlementGrantPrompt; agreed: InstallAnswers; changed: boolean };

export function InstalledAppCard({
  item,
  busy = false,
  busyAction,
  onOpen = () => {},
  onStop = () => {},
  onLogs = () => {},
}: {
  item: InstalledRuntimeApp;
  busy?: boolean;
  busyAction?: 'opening' | 'stopping';
  onOpen?: () => void;
  onStop?: () => void;
  onLogs?: () => void;
}) {
  const app = item.app;
  return (
    <article
      data-hover-glide-item=""
      className="hover-glide-card hover-glide-card-raised flex min-h-56 flex-col rounded-md border border-[var(--color-border)] bg-[var(--color-surface-raised)] p-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] text-sm font-semibold"
            aria-hidden
          >
            {app.name.slice(0, 1).toUpperCase()}
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold">{app.name}</h2>
            <div className="font-mono text-xs text-[var(--color-muted-foreground)]">v{app.version}</div>
          </div>
        </div>
        <StatusPill
          tone={
            item.state === 'running'
              ? 'success'
              : item.state === 'degraded'
                ? 'warning'
                : item.state === 'failed'
                  ? 'error'
                  : item.state === 'starting'
                    ? 'info'
                    : 'neutral'
          }
          label={
            item.state === 'running'
              ? 'Running'
              : item.state === 'degraded'
                ? 'Degraded'
                : item.state === 'starting'
                  ? 'Starting'
                  : item.state === 'exited'
                    ? `Exited (${item.exitCode ?? '?'})`
                    : item.state === 'failed'
                      ? 'Failed'
                      : 'Stopped'
          }
          activity={item.state === 'starting' ? 'spin' : 'static'}
        />
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted-foreground)]">
        <span className="rounded bg-[var(--color-muted)] px-1.5 py-0.5 text-micro font-medium">
          {item.entitlement?.license ?? app.license}
        </span>
        <span>
          {item.entitlement
            ? `granted ${item.entitlement.grantedAt.slice(0, 10)}`
            : `installed ${app.installedAt.slice(0, 10)}`}
        </span>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {app.controlsSummary.serviceCount > 1 ? (
          <Tag
            emphasis="info"
            title={app.controlsSummary.serviceNames.length ? app.controlsSummary.serviceNames.join(', ') : undefined}
          >
            {app.controlsSummary.serviceCount} services
            {app.controlsSummary.serviceNames.length ? `: ${app.controlsSummary.serviceNames.join(', ')}` : ''}
          </Tag>
        ) : null}
        <StatusPill tone="sandbox" label="sandboxed" dot={false} />
        <span className="font-mono text-micro text-[var(--color-muted-foreground)]">
          egress:{' '}
          {app.controlsSummary.egressHosts.length
            ? `${app.controlsSummary.egressHosts.length} host${app.controlsSummary.egressHosts.length === 1 ? '' : 's'}`
            : 'none'}
        </span>
      </div>
      <p className="mt-3 flex-1 text-xs text-[var(--color-muted-foreground)]">
        {app.publisher.tier === 'unknown' ? 'Unknown Publisher' : app.publisher.name}
      </p>
      <div className="mt-4 flex items-center gap-2">
        {item.ui.type === 'web' ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={onOpen}
            aria-label={`Open ${app.name}`}
            aria-busy={busy && busyAction === 'opening'}
          >
            {busy && busyAction === 'opening' ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> Opening…
              </>
            ) : (
              'Open'
            )}
          </Button>
        ) : (
          <span className="font-mono text-micro text-[var(--color-muted-foreground)]">No UI</span>
        )}
        {item.state === 'running' || item.state === 'degraded' ? (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={onStop}
            aria-label={`Stop ${app.name}`}
            aria-busy={busy && busyAction === 'stopping'}
          >
            {busy && busyAction === 'stopping' ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> Stopping…
              </>
            ) : (
              'Stop'
            )}
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" disabled={busy} onClick={onLogs} aria-label={`Logs for ${app.name}`}>
          Logs
        </Button>
      </div>
    </article>
  );
}

function InstallFromFileButton({ onClick, busy }: { onClick: () => void; busy?: string | null }) {
  const installing = busy === 'pick' || busy === 'install';
  const label = busy === 'pick' ? 'Choose bundle…' : busy === 'install' ? 'Installing…' : 'Install from file';
  return (
    <Button
      size="sm"
      onClick={() => {
        if (!installing) onClick();
      }}
      aria-disabled={installing}
      aria-label={label}
      aria-busy={installing}
    >
      <FolderOpen className="h-4 w-4" aria-hidden />
      <span className="inline-grid">
        <span className="invisible col-start-1 row-start-1" aria-hidden>
          Install from file
        </span>
        <span className="col-start-1 row-start-1" aria-hidden>
          {label}
        </span>
      </span>
    </Button>
  );
}

export function InstalledAppsEmptyState({
  filtered = false,
  onInstall,
  busy,
}: {
  filtered?: boolean;
  onInstall?: () => void;
  busy?: string | null;
}) {
  return (
    <EmptyState
      icon={Grid2X2}
      title={filtered ? 'No installed apps match' : 'No apps installed in this workspace'}
      description={
        filtered ? (
          'Try a different search.'
        ) : (
          <>
            Browse the verified catalogue or install a local <code className="font-mono">.appliance.zip</code> bundle.
          </>
        )
      }
      action={!filtered && onInstall ? <InstallFromFileButton onClick={onInstall} busy={busy} /> : undefined}
    />
  );
}

interface Notice {
  title: string;
  message: string;
}

export function InstalledAppsPage() {
  const host = useHost();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { cluster, kind, isLoading: workspaceLoading } = useCurrentWorkspace();
  const target = cluster?.id ?? 'local';
  const workspaceName = kind === 'cloud' ? (cluster?.name ?? target) : localMachineLabel(host.platform);
  const [apps, setApps] = React.useState<InstalledRuntimeApp[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<Notice | null>(null);
  const [announcement, setAnnouncement] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [pending, setPending] = React.useState<PendingWarning | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [busyAction, setBusyAction] = React.useState<'opening' | 'stopping' | null>(null);
  // The newest thing that can end in a question. An earlier one asks nothing any more.
  const asking = React.useRef(0);
  const [runtimeWslMode, setRuntimeWslMode] = React.useState<'strict' | 'cooperative'>('strict');

  React.useEffect(() => {
    if (host.platform !== 'windows' || !host.vm) return;
    let current = true;
    void host.vm
      .instance('appliance-runtime')
      .egress.get()
      .then((policy) => {
        if (current) setRuntimeWslMode(policy.wslMode === 'cooperative' ? 'cooperative' : 'strict');
      })
      .catch(() => {
        // Missing/corrupt state is strict by contract.
      });
    return () => {
      current = false;
    };
  }, [host.platform, host.vm]);

  const refresh = React.useCallback(
    async (quiet = false) => {
      if (!host.installedApps) {
        setError('Installed apps are available in the Appliance desktop app.');
        setLoading(false);
        return;
      }
      if (!quiet) setLoading(true);
      try {
        setApps(await host.installedApps.list(target));
        setError(null);
      } catch (cause) {
        console.error('[installed-apps] list failed', cause);
        setError(errorMessage(cause, 'Installed apps could not be loaded.'));
      } finally {
        if (!quiet) setLoading(false);
      }
    },
    [host.installedApps, target]
  );

  React.useEffect(() => {
    if (!workspaceLoading) void refresh();
  }, [refresh, workspaceLoading]);

  React.useEffect(() => {
    if (!apps.some((item) => item.state === 'running' || item.state === 'degraded' || item.state === 'starting'))
      return;
    const timer = window.setInterval(() => void refresh(true), 1_500);
    return () => window.clearInterval(timer);
  }, [apps, refresh]);

  const installSource = async (source: string, agreed: InstallAnswers = { acceptUnknownPublisher: false }) => {
    if (!host.installedApps) return;
    await paintPending(() => setBusy('install'));
    try {
      const installed = await installAgreed(host.installedApps, source, target, agreed);
      setPending(null);
      setNotice({
        title: 'Installed',
        message: `${installed.name} ${installed.version} was installed for ${workspaceName}.`,
      });
      await refresh();
    } catch (cause) {
      const prompt = parseUnknownPublisherError(cause);
      const grantPrompt = parseEntitlementGrantError(cause);
      const { digest } = grantPrompt ?? {};
      const changed = Boolean(digest && agreed.expectDigest && digest !== agreed.expectDigest);
      if (prompt)
        setPending({
          kind: 'publisher',
          action: 'install',
          source,
          prompt,
          changed: Boolean(agreed.acceptUnknownPublisher || agreed.grantIds),
        });
      else if (grantPrompt) {
        const still = changed ? { acceptUnknownPublisher: false } : agreed;
        const next = { ...still, ...(digest && { expectDigest: digest }) };
        setPending({ kind: 'grant', source, prompt: grantPrompt, agreed: next, changed });
      } else {
        console.error('[installed-apps] install failed', cause);
        setError(errorMessage(cause, 'The bundle could not be installed.'));
      }
    } finally {
      setBusy(null);
    }
  };

  const pickAndInstall = async () => {
    if (!host.installedApps || busy === 'pick' || busy === 'install') return;
    asking.current += 1;
    // Acknowledge the picker before awaiting it; installSource carries the busy state onward.
    await paintPending(() => setBusy('pick'));
    try {
      const source = await host.installedApps.pickBundle();
      if (source) await installSource(source);
    } catch (cause) {
      setError(errorMessage(cause, 'The bundle picker could not be opened.'));
    } finally {
      setBusy(null);
    }
  };

  const openApp = async (item: InstalledRuntimeApp, answer?: RuntimeOpenAnswer) => {
    if (!host.installedApps) return;
    if (item.ui.type !== 'web') {
      setNotice({
        title: 'No UI',
        message: `${item.app.name} does not declare ui.type: web. View logs with appliance runtime logs ${item.app.appId}.`,
      });
      return;
    }
    const turn = ++asking.current;
    await paintPending(() => {
      setBusy(item.app.appId);
      setBusyAction('opening');
    });
    const openMetric = {
      kind:
        item.state === 'running' || item.state === 'degraded' || item.state === 'starting'
          ? ('warm' as const)
          : ('cold' as const),
      startedAtMs: Date.now(),
    };
    try {
      const result = await host.installedApps.run(item.app.appId, target, answer);
      if ('question' in result) {
        if (turn === asking.current) {
          const { question } = result;
          setPending({ kind: 'publisher', action: 'open', app: item, question, changed: Boolean(answer) });
        }
        return;
      }
      if (turn === asking.current) setPending(null);
      if (result.urls[0]) {
        await host.installedApps.openWindow(item.app.appId, target, result.urls[0], openMetric);
      }
      const message = result.urls[0]
        ? `${item.app.name} is running.`
        : `${item.app.name} started, but it does not publish a browser URL.`;
      setAnnouncement(message);
      toast(message);
      await refresh(true);
    } catch (cause) {
      console.error('[installed-apps] open failed', cause);
      const message = errorMessage(cause, `Could not open ${item.app.name}.`);
      if (turn === asking.current) setPending(null);
      setAnnouncement(message);
      toast(message, { variant: 'error' });
      // It can have been stopped because of that.
      await refresh(true);
    } finally {
      if (turn === asking.current) {
        setBusy(null);
        setBusyAction(null);
      }
    }
  };

  const publisherPrompt =
    pending?.kind !== 'publisher'
      ? null
      : pending.action === 'open'
        ? promptForOpening(pending.question)
        : pending.prompt;
  const agree = (remember: boolean) => {
    if (pending?.kind !== 'publisher') return;
    void (pending.action === 'install'
      ? installSource(pending.source, yesTo(pending.prompt))
      : openApp(pending.app, { subject: pending.question.subject, remember }));
  };

  const stopApp = async (item: InstalledRuntimeApp) => {
    if (!host.installedApps) return;
    await paintPending(() => {
      setBusy(item.app.appId);
      setBusyAction('stopping');
    });
    recordAppStopStart(item.app.appId);
    try {
      await host.installedApps.stop(item.app.appId);
      const message = `${item.app.name} is stopped.`;
      setAnnouncement(message);
      toast(message);
      await refresh(true);
    } catch (cause) {
      clearAppStopStart(item.app.appId);
      console.error('[installed-apps] stop failed', cause);
      const message = errorMessage(cause, `Could not stop ${item.app.name}.`);
      setAnnouncement(message);
      toast(message, { variant: 'error' });
    } finally {
      setBusy(null);
      setBusyAction(null);
    }
  };

  const visible = apps.filter((item) =>
    [item.app.name, item.app.appId, item.app.version, item.app.license]
      .join('\n')
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase())
  );
  const running = apps.filter((item) => item.state === 'running').length;

  return (
    <PageShell rail="browse">
      <PageHeader
        title="Installed Apps"
        description={`${workspaceName}${cluster?.apiServerUrl ? ` · ${cluster.apiServerUrl}` : ''} · ${apps.length} app${apps.length === 1 ? '' : 's'}, ${running} running`}
        action={
          <>
            <Button variant="outline" size="sm" onClick={() => navigate('/catalogue')}>
              Browse catalogue
            </Button>
            <InstallFromFileButton onClick={() => void pickAndInstall()} busy={busy} />
          </>
        }
      />

      <BannerPresence>
        {notice ? (
          <Banner key="notice" tone="success" title={notice.title} className="mb-4" onDismiss={() => setNotice(null)}>
            {notice.message}
          </Banner>
        ) : null}
      </BannerPresence>
      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>
      <BannerPresence>
        {error ? (
          <Banner
            key="error"
            tone="error"
            title="Installed Apps error"
            className="mb-4"
            onDismiss={() => setError(null)}
          >
            {error}
          </Banner>
        ) : null}
      </BannerPresence>

      {apps.length > 0 ? (
        <label className="relative mb-5 block max-w-sm">
          <span className="sr-only">Search installed apps</span>
          <Search
            className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[var(--color-muted-foreground)]"
            aria-hidden
          />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search apps…"
            className="pl-9"
          />
        </label>
      ) : null}

      {loading ? (
        <SectionCard>
          <p className="py-16 text-center text-sm text-[var(--color-muted-foreground)]" role="status">
            Loading installed apps…
          </p>
        </SectionCard>
      ) : visible.length === 0 ? (
        <InstalledAppsEmptyState filtered={apps.length > 0} onInstall={() => void pickAndInstall()} busy={busy} />
      ) : (
        <HoverGlide className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {visible.map((item) => (
            <InstalledAppCard
              key={item.app.appId}
              item={item}
              busy={busy === item.app.appId}
              busyAction={busy === item.app.appId ? (busyAction ?? undefined) : undefined}
              onOpen={() => void openApp(item)}
              onStop={() => void stopApp(item)}
              onLogs={() =>
                setNotice({
                  title: `${item.app.name} logs`,
                  message: `Run appliance runtime logs ${item.app.appId} in the terminal.`,
                })
              }
            />
          ))}
        </HoverGlide>
      )}

      <UnknownPublisherDialog
        prompt={publisherPrompt}
        action={pending?.kind === 'publisher' ? pending.action : 'install'}
        changed={pending?.kind === 'publisher' && pending.changed}
        busy={busy !== null}
        onCancel={() => setPending(null)}
        onAccept={() => agree(false)}
        onRemember={pending?.kind === 'publisher' && pending.action === 'open' ? () => agree(true) : undefined}
      />
      <GrantDialog
        prompt={pending?.kind === 'grant' ? pending.prompt : null}
        changed={pending?.kind === 'grant' && pending.changed}
        busy={busy !== null}
        platform={host.platform}
        wslMode={runtimeWslMode}
        onCancel={() => setPending(null)}
        onGrant={(grantIds) =>
          pending?.kind === 'grant' && void installSource(pending.source, { ...pending.agreed, grantIds })
        }
      />
    </PageShell>
  );
}

export { UnknownPublisherDialog } from './unknown-publisher-dialog';
export { GrantDialog } from './grant-dialog';
