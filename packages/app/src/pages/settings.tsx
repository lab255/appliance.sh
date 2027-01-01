import { paintPending } from '@/lib/paint-pending';
import * as React from 'react';
import { Skeleton, SkeletonSwap } from '@appliance.sh/ui';
import { RefreshCw, Download, ArrowUpCircle, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FriendlyError } from '@/components/friendly-error';
import { KeyValueList } from '@/components/ui/key-value-list';
import { PageHeader, PageShell } from '@/components/ui/page-shell';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { useHost } from '@/providers/host-provider';
import { dismissOnboarding, resetOnboarding } from '@/lib/local-runtime';
import { AccountSection } from '@/pages/settings-account';
import { DesktopSwitchSection } from '@/pages/settings-desktop';
import { NewerVersionCheck } from '@/components/newer-version';
import { TeamSection } from '@/pages/settings-team';
import type { AvailableUpdate, UpdateProgress } from '@/lib/host';
import { cn } from '@/lib/utils';
import { useAppMode } from '@/hooks/use-app-mode';
import type { AppMode } from '@/lib/host';
import type { EntitlementSuggestion } from '@appliance.sh/sdk';
import { errorMessage } from '@/lib/installed-apps';

// Settings follows the current navigation in docs/desktop-ia.md. Cluster CRUD
// and the cloud-lifecycle panels moved to ②
// Clusters (`/clusters` + `/clusters/:id`) in I2; agent sign-in moved to ④
// Agents in I4. The header keeps the "find them under Clusters / Agents"
// redirect note so no one dead-ends here looking for the old surfaces.
export function SettingsPage() {
  const host = useHost();
  const canBootstrap = Boolean(host.bootstrap);
  const canSelfUpdate = Boolean(host.updater);
  // The first-run "replay setup" preference only has an effect where the
  // first-run welcome shows — the desktop local-runtime shell (host.vm).
  const canReplaySetup = Boolean(host.vm);

  return (
    <PageShell rail="detail" className="space-y-6">
      <PageHeader title="Settings" description="Mode, updates, team access, and preferences for this desktop app." />

      {host.desktopSwitch ? <DesktopSwitchSection desktop={host.desktopSwitch} /> : null}

      {host.appMode ? <ModeSection /> : null}

      {host.account ? <AccountSection /> : null}

      <TeamSection />

      {canSelfUpdate ? <UpdatesSection /> : null}
      {host.updatedWithPackage ? (
        <SectionCard title="Updates">
          <p className="text-sm">Updates for Appliance Classic come with Appliance.</p>
          <NewerVersionCheck />
        </SectionCard>
      ) : null}

      {canReplaySetup ? <PreferencesSection /> : null}

      {host.entitlements ? <EntitlementsSection /> : null}

      <section aria-labelledby="about-heading" className="px-1">
        <h2 id="about-heading" className="mb-2 text-sm font-semibold">
          About
        </h2>
        <KeyValueList
          items={[
            { key: 'version', label: 'Version', value: __APPLIANCE_VERSION__, mono: true },
            { key: 'built', label: 'Built', value: new Date(__APPLIANCE_BUILD_TIME__).toLocaleString() },
            { key: 'shell', label: 'App', value: canBootstrap ? 'Desktop' : 'Web' },
          ]}
        />
      </section>
    </PageShell>
  );
}

function EntitlementsSection() {
  const host = useHost();
  const [suggestions, setSuggestions] = React.useState<EntitlementSuggestion[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [loaded, setLoaded] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [confirming, setConfirming] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const refresh = React.useCallback(async () => {
    if (!host.entitlements) return;
    setLoading(true);
    try {
      setSuggestions(await host.entitlements.suggestions(30));
      setLoaded(true);
      setError(null);
    } catch (cause) {
      console.error('[settings] entitlement suggestions failed', cause);
      setError(errorMessage(cause, 'Entitlement suggestions could not be loaded.'));
    } finally {
      setLoading(false);
    }
  }, [host.entitlements]);

  React.useEffect(() => void refresh(), [refresh]);

  const revoke = async (suggestion: EntitlementSuggestion) => {
    if (!host.entitlements) return;
    await paintPending(() => setBusy(`${suggestion.appId}:${suggestion.grant.id}`));
    try {
      await host.entitlements.revoke(suggestion.appId, suggestion.grant.id);
      setConfirming(null);
      await refresh();
    } catch (cause) {
      console.error('[settings] entitlement revoke failed', cause);
      setError(errorMessage(cause, 'The grant could not be revoked.'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <SectionCard
      title="Entitlements"
      description="Review controls not used for at least 30 days. Suggestions never revoke automatically."
    >
      {error ? (
        <p className="mb-3 text-xs text-[var(--color-destructive-foreground)]" role="alert">
          {error}
          <Button
            size="sm"
            variant="outline"
            disabled={loading}
            onClick={async () => {
              await paintPending(() => setLoading(true));
              await refresh();
            }}
          >
            Retry
          </Button>
        </p>
      ) : null}
      <SkeletonSwap
        className="min-h-10"
        loading={loading && !loaded && !error}
        fallback={
          <div role="status" aria-label="Checking grant usage" className="space-y-1">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-4 w-64" />
          </div>
        }
      >
        {!loaded && error ? null : suggestions.length === 0 ? (
          <EntitlementsEmptyState />
        ) : (
          <ul className="divide-y divide-[var(--color-border)]" aria-label="Suggested entitlement revocations">
            {suggestions.map((suggestion) => {
              const key = `${suggestion.appId}:${suggestion.grant.id}`;
              return (
                <EntitlementSuggestionRow
                  key={key}
                  suggestion={suggestion}
                  confirming={confirming === key}
                  busy={busy === key}
                  anotherBusy={busy !== null && busy !== key}
                  onReview={() => setConfirming(key)}
                  onRevoke={() => void revoke(suggestion)}
                  onKeep={() => setConfirming(null)}
                />
              );
            })}
          </ul>
        )}
      </SkeletonSwap>
    </SectionCard>
  );
}

export function EntitlementsEmptyState() {
  return (
    <div className="flex items-start gap-2 text-xs text-[var(--color-muted-foreground)]">
      <ShieldCheck className="h-4 w-4 text-[var(--color-success-foreground)]" aria-hidden />
      <div>
        <div className="font-medium text-[var(--color-foreground)]">All entitlement grants are active</div>
        <div className="mt-0.5">No non-mount grants have been unused for 30 days.</div>
      </div>
    </div>
  );
}

export function EntitlementSuggestionRow({
  suggestion,
  confirming,
  busy,
  anotherBusy,
  onReview,
  onRevoke,
  onKeep,
}: {
  suggestion: EntitlementSuggestion;
  confirming: boolean;
  busy: boolean;
  anotherBusy: boolean;
  onReview: () => void;
  onRevoke: () => void;
  onKeep: () => void;
}) {
  return (
    <li className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0">
        <div className="truncate text-sm font-medium">{suggestion.appId}</div>
        <div className="mt-0.5 truncate text-xs text-[var(--color-muted-foreground)]">
          {controlKind(suggestion)} · <span className="font-mono">{suggestion.grant.id}</span> · last used{' '}
          {suggestion.lastUsedAt?.slice(0, 10) ?? 'never'}
        </div>
      </div>
      {confirming ? (
        <div
          className="flex shrink-0 items-center gap-2"
          role="group"
          aria-label={`Confirm revoke from ${suggestion.appId}`}
        >
          <span className="text-xs">
            Revoke <span className="font-mono">{suggestion.grant.id}</span> from {suggestion.appId}?
          </span>
          <Button size="sm" disabled={busy} onClick={onRevoke}>
            {busy ? 'Revoking…' : 'Revoke'}
          </Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={onKeep}>
            Keep
          </Button>
        </div>
      ) : (
        <Button
          variant="outline"
          size="sm"
          disabled={busy || anotherBusy}
          onClick={onReview}
          aria-label={`Review revoking ${suggestion.grant.id} from ${suggestion.appId}`}
        >
          Revoke
        </Button>
      )}
    </li>
  );
}

function controlKind(suggestion: EntitlementSuggestion): string {
  switch (suggestion.grant.control) {
    case 'egress-host':
      return 'Network';
    case 'mount':
      return 'Mount';
    case 'published-port':
      return 'Port';
    case 'resources':
      return 'Resources';
  }
}

function ModeSection() {
  const { mode, isLoading, isSaving, error, setMode } = useAppMode();
  const optionRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
  const options: Array<{ mode: AppMode; label: string }> = [
    { mode: 'user', label: 'Use apps' },
    { mode: 'developer', label: 'Build apps' },
  ];
  const moveSelection = (index: number, direction: -1 | 1) => {
    const nextIndex = (index + direction + options.length) % options.length;
    const next = options[nextIndex];
    optionRefs.current[nextIndex]?.focus();
    void setMode(next.mode).catch(() => undefined);
  };
  return (
    <Section title="Mode" description="Choose how much of the desktop workspace to show.">
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="text-sm">App mode</div>
          <p className="mt-0.5 max-w-xl text-xs leading-4 text-[var(--color-muted-foreground)]">
            Developer mode adds Setup, Projects, Agents, Machine and Cloud to the sidebar, plus the terminal dock.
            Installed apps keep running either way.
          </p>
        </div>
        <div
          role="radiogroup"
          aria-label="App mode"
          className="inline-flex shrink-0 overflow-hidden rounded-md border border-[var(--color-border)]"
        >
          {options.map((option, index) => (
            <button
              key={option.mode}
              ref={(element) => {
                optionRefs.current[index] = element;
              }}
              type="button"
              role="radio"
              aria-checked={mode === option.mode}
              tabIndex={mode === option.mode || (!mode && index === 0) ? 0 : -1}
              disabled={isLoading || isSaving}
              onClick={() => void setMode(option.mode).catch(() => undefined)}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                event.preventDefault();
                moveSelection(index, event.key === 'ArrowLeft' ? -1 : 1);
              }}
              className={cn(
                'px-3 py-1.5 text-xs font-medium text-[var(--color-muted-foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-ring)] disabled:opacity-60',
                mode === option.mode && 'bg-[var(--color-accent)] text-[var(--color-foreground)]'
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-xs text-[var(--color-destructive-foreground)]">
          Couldn't save the mode change.
        </p>
      ) : null}
    </Section>
  );
}

type UpdatePhase = 'idle' | 'checking' | 'available' | 'up-to-date' | 'downloading' | 'ready' | 'failed';

/**
 * Self-update panel for the desktop shell. Drives the Tauri updater
 * through `host.updater`: check the signed feed, download+install the
 * new bundle with a progress bar, then offer a relaunch into it. Only
 * rendered when `host.updater` exists (desktop-only).
 */
function UpdatesSection() {
  const host = useHost();
  const [phase, setPhase] = React.useState<UpdatePhase>('idle');
  const [relaunching, setRelaunching] = React.useState(false);
  const [update, setUpdate] = React.useState<AvailableUpdate | null>(null);
  const [progress, setProgress] = React.useState<UpdateProgress | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // Which step failed — picks the plain-language headline.
  const [errorStep, setErrorStep] = React.useState<'check' | 'install' | 'relaunch' | null>(null);

  const onCheck = async () => {
    if (!host.updater) return;
    await paintPending(() => {
      setPhase('checking');
      setError(null);
      setErrorStep(null);
      setProgress(null);
    });
    try {
      const found = await host.updater.check();
      if (found) {
        setUpdate(found);
        setPhase('available');
      } else {
        setUpdate(null);
        setPhase('up-to-date');
      }
    } catch (err) {
      setPhase('failed');
      setError(err instanceof Error ? err.message : String(err));
      setErrorStep('check');
    }
  };

  const onInstall = async () => {
    if (!host.updater) return;
    await paintPending(() => {
      setPhase('downloading');
      setError(null);
      setErrorStep(null);
      setProgress({ downloaded: 0 });
    });
    try {
      await host.updater.downloadAndInstall((p) => setProgress(p));
      setPhase('ready');
    } catch (err) {
      setPhase('failed');
      setError(err instanceof Error ? err.message : String(err));
      setErrorStep('install');
    }
  };

  const onRelaunch = async () => {
    if (!host.updater || relaunching) return;
    await paintPending(() => setRelaunching(true));
    try {
      await host.updater.relaunch();
    } catch (err) {
      // A failed relaunch isn't fatal — the update is already installed
      // and will apply on the next manual restart. Surface it but keep
      // the "ready" state so the user can retry or quit themselves.
      setError(err instanceof Error ? err.message : String(err));
      setErrorStep('relaunch');
    } finally {
      setRelaunching(false);
    }
  };

  const pct =
    progress && progress.contentLength
      ? Math.min(100, Math.round((progress.downloaded / progress.contentLength) * 100))
      : null;

  return (
    <Section title="Updates" description="Check for a newer signed build and install it.">
      <div className="space-y-3">
        <div className="grid grid-cols-[auto_1fr] items-baseline gap-4">
          <dt className="text-xs text-[var(--color-muted-foreground)]">Installed</dt>
          <dd className="text-sm">
            <code className="font-mono text-xs">{__APPLIANCE_VERSION__}</code>
          </dd>
        </div>

        {phase === 'available' && update ? (
          <div className="grid grid-cols-[auto_1fr] items-baseline gap-4">
            <dt className="text-xs text-[var(--color-muted-foreground)]">Available</dt>
            <dd className="text-sm">
              <code className="font-mono text-xs text-[var(--color-accent)]">{update.version}</code>
              {update.date ? (
                <span className="ml-2 text-xs text-[var(--color-muted-foreground)]">
                  {new Date(update.date).toLocaleDateString()}
                </span>
              ) : null}
            </dd>
          </div>
        ) : null}

        {phase === 'available' && update?.notes ? (
          <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-xs whitespace-pre-wrap text-[var(--color-muted-foreground)]">
            {update.notes}
          </div>
        ) : null}

        {phase === 'downloading' ? (
          <div className="space-y-1">
            <div
              role="progressbar"
              aria-label="Update download"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct ?? undefined}
              aria-valuetext={pct === null ? 'Downloading' : `${pct}%`}
              className="h-2 w-full overflow-hidden rounded-full bg-[var(--color-border)]"
            >
              <div
                className={cn('h-full bg-[var(--color-accent)] transition-all', pct === null && 'animate-pulse w-1/3')}
                style={pct === null ? undefined : { width: `${pct}%` }}
              />
            </div>
            <div className="text-xs text-[var(--color-muted-foreground)]">
              {pct === null ? 'Downloading…' : `Downloading ${pct}%`}
            </div>
          </div>
        ) : null}

        <div className="flex items-center gap-2">
          {phase === 'available' ? (
            <Button size="sm" onClick={onInstall}>
              <Download className="h-4 w-4" /> Download &amp; install {update?.version}
            </Button>
          ) : phase === 'ready' ? (
            <Button
              size="sm"
              onClick={onRelaunch}
              aria-disabled={relaunching}
              aria-busy={relaunching}
              aria-label={relaunching ? 'Restarting…' : 'Restart to update'}
            >
              <ArrowUpCircle className="h-4 w-4" aria-hidden />{' '}
              <span className="inline-grid" aria-hidden>
                <span className="invisible col-start-1 row-start-1">Restart to update</span>
                <span className="invisible col-start-1 row-start-1">Restarting…</span>
                <span className="col-start-1 row-start-1">{relaunching ? 'Restarting…' : 'Restart to update'}</span>
              </span>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={onCheck}
              disabled={phase === 'checking' || phase === 'downloading'}
            >
              <RefreshCw className={cn('h-4 w-4', phase === 'checking' && 'animate-spin')} />
              {phase === 'checking' ? 'Checking…' : 'Check for updates'}
            </Button>
          )}

          <span role="status" aria-live="polite" aria-atomic="true">
            {phase === 'up-to-date' ? <StatusPill tone="neutral" label="Up to date" /> : null}
            {phase === 'available' ? <span className="sr-only">Update {update?.version} is available</span> : null}
            {phase === 'ready' ? <StatusPill tone="neutral" label="Installed — restart ready" /> : null}
            {phase === 'checking' ? <span className="sr-only">Checking for updates</span> : null}
            {phase === 'downloading' ? <span className="sr-only">Downloading update</span> : null}
            {phase === 'failed' ? <StatusPill tone="error" label="Update failed" /> : null}
          </span>
        </div>

        {error ? (
          <FriendlyError
            error={error}
            fallbackHeadline={
              errorStep === 'relaunch'
                ? 'The app couldn’t restart. Quit and reopen it to finish updating.'
                : errorStep === 'check'
                  ? "Couldn't check for updates"
                  : "The update couldn't be installed"
            }
          />
        ) : null}
      </div>
    </Section>
  );
}

/**
 * App-level preferences (⑤ Settings → Preferences). Today this is just the
 * "replay first-run setup" control: it clears the onboarding-dismissed flag
 * so the welcome screen shows again next time the shell is unconfigured.
 * Only rendered on the desktop shell, where the first-run welcome exists.
 */
function PreferencesSection() {
  const [willShow, setWillShow] = React.useState(false);
  const onReplay = () => {
    resetOnboarding();
    setWillShow(true);
  };
  return (
    <Section title="Preferences" description="Preferences for this desktop app.">
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="text-sm">Show welcome again</div>
          <p className="mt-0.5 text-xs text-[var(--color-muted-foreground)]">
            Show the welcome screen on the next launch when nothing is set up.
          </p>
        </div>
        {willShow ? (
          <span className="flex items-center gap-2">
            <StatusPill tone="neutral" label="Will show when nothing is set up" />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                dismissOnboarding();
                setWillShow(false);
              }}
            >
              Undo
            </Button>
          </span>
        ) : (
          <Button variant="outline" size="sm" onClick={onReplay}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Show on next launch
          </Button>
        )}
      </div>
    </Section>
  );
}

function Section({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <SectionCard title={title} description={description}>
      <dl className="space-y-2">{children}</dl>
    </SectionCard>
  );
}
