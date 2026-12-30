import { RefetchButton } from '@/components/refetch-button';
import { paintPending } from '@/lib/paint-pending';
import { isUnreadableWorkbenchFile, workbenchErrorMessage } from './errors';
import * as React from 'react';
import { Link, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogTrigger } from '@appliance.sh/ui/dialog';
import { PageHeader, PageShell } from '@/components/ui/page-shell';
import { useHost } from '@/providers/host-provider';
import type { WorkbenchWorkspace } from '@/lib/host';

export const workspaceUrl = (directory: string) => `/workbench/${encodeURIComponent(directory)}`;
export const workspaceName = (workspace: WorkbenchWorkspace) =>
  workspace.binding.label || workspace.directory.split(/[/\\]/).filter(Boolean).at(-1) || workspace.directory;

export function WorkbenchPage() {
  const host = useHost();
  const navigate = useNavigate();
  const [open, setOpen] = React.useState(false);
  const [blank, setBlank] = React.useState(false);
  const [name, setName] = React.useState('');
  const [parent, setParent] = React.useState('');
  const [error, setError] = React.useState('');
  const [working, setWorking] = React.useState<'open' | 'create' | 'parent' | null>(null);
  const busy = working !== null;
  const [removing, setRemoving] = React.useState<string | null>(null);
  const [removeError, setRemoveError] = React.useState('');
  const query = useQuery({
    queryKey: ['workbench'],
    queryFn: () => host.workbench!.list(),
    enabled: !!host.workbench,
    retry: (failureCount, error) => !isUnreadableWorkbenchFile(error) && failureCount < 3,
  });
  async function existing() {
    await paintPending(() => {
      setWorking('open');
      // The first view of the dialog says that it opens a folder.
      setBlank(false);
      setError('');
    });
    try {
      const directory = await host.local?.pickDirectory();
      if (directory) {
        const workspace = await host.workbench!.open(directory);
        navigate(workspaceUrl(workspace.directory), { state: { workspace } });
      }
    } catch (e) {
      setError(workbenchErrorMessage(e));
    } finally {
      setWorking(null);
    }
  }
  async function create(event: React.FormEvent) {
    event.preventDefault();
    await paintPending(() => {
      setWorking('create');
      setError('');
    });
    try {
      const workspace = await host.workbench!.create(parent, name);
      navigate(workspaceUrl(workspace.directory), { state: { workspace } });
    } catch (e) {
      setError(workbenchErrorMessage(e));
    } finally {
      setWorking(null);
    }
  }
  return (
    <PageShell rail="browse">
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!busy) {
            setOpen(value);
            if (!value) {
              setBlank(false);
              setError('');
            }
          }
        }}
      >
        <PageHeader
          title="Workbench"
          action={
            <DialogTrigger asChild>
              <Button disabled={!host.workbench}>Create workspace</Button>
            </DialogTrigger>
          }
        />
        <DialogContent className="left-0 top-0 right-0 bottom-0 m-auto h-fit translate-x-0 translate-y-0">
          <div className="mb-4 space-y-2">
            <DialogTitle>Create workspace</DialogTitle>
            <DialogDescription>Open a project folder or start with a blank folder.</DialogDescription>
          </div>
          {!blank ? (
            <div className="flex flex-wrap gap-3">
              <Button onClick={existing} disabled={busy}>
                {working === 'open' ? 'Opening folder…' : 'Open existing project'}
              </Button>
              <Button variant="outline" onClick={() => setBlank(true)} disabled={busy}>
                Create blank workspace
              </Button>
            </div>
          ) : (
            <form onSubmit={create} className="space-y-4">
              <label className="block space-y-2">
                Name
                <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus required disabled={busy} />
              </label>
              <label className="block space-y-2">
                Parent directory
                <Input value={parent} onChange={(e) => setParent(e.target.value)} required disabled={busy} />
              </label>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={async () => {
                  await paintPending(() => {
                    setWorking('parent');
                    setError('');
                  });
                  try {
                    const value = await host.local?.pickDirectory();
                    if (value) setParent(value);
                  } catch (e) {
                    setError(workbenchErrorMessage(e));
                  } finally {
                    setWorking(null);
                  }
                }}
              >
                {working === 'parent' ? 'Opening folder…' : 'Choose parent directory'}
              </Button>
              <p className="break-all font-mono text-sm">
                {parent
                  ? `${parent.replace(/[/\\]$/, '')}${parent.includes('\\') ? '\\' : '/'}${name}`
                  : 'Choose a parent directory to preview the absolute path.'}
              </p>
              <p className="text-sm text-[var(--color-muted-foreground)]">
                Creates only a new folder. No agent starts automatically.
              </p>
              <div className="flex gap-3">
                <Button type="submit" disabled={busy || !name || !parent}>
                  {working === 'create' ? 'Creating…' : 'Create blank workspace'}
                </Button>
                <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(false)}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
          <div className="min-h-6">
            {error && (
              <p role="alert" className="text-sm text-[var(--color-destructive)]">
                {error}
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>
      {!host.workbench ? (
        <p>Workbench requires the desktop app. Agent execution is available on a development machine.</p>
      ) : (
        <div className="min-h-64">
          {query.isPending && <p role="status">Loading workspaces…</p>}
          {query.isError && (
            <div role="alert">
              {workbenchErrorMessage(query.error)}
              {!isUnreadableWorkbenchFile(query.error) && (
                <RefetchButton variant="outline" onRefetch={() => query.refetch()}>
                  Retry
                </RefetchButton>
              )}
            </div>
          )}
          {query.data?.length === 0 && (
            <div className="space-y-4 rounded-lg border border-[var(--color-border)] p-6">
              <p>No workspaces yet. Open a project folder or start with a blank folder.</p>
              <div className="flex flex-wrap gap-3">
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setOpen(true);
                    void existing();
                  }}
                >
                  {working === 'open' ? 'Opening folder…' : 'Open existing project'}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => {
                    setBlank(true);
                    setOpen(true);
                  }}
                >
                  Create blank workspace
                </Button>
              </div>
            </div>
          )}
          {removeError && <p role="alert">{removeError}</p>}
          {query.data?.map((workspace) => {
            const errorMessage = workspace.error ? workbenchErrorMessage(workspace.error) : '';
            const latest = [...workspace.sessions].sort((a, b) =>
              (b.endedAt || b.launchedAt || '').localeCompare(a.endedAt || a.launchedAt || '')
            )[0];
            return (
              <div key={workspace.directory} className="mb-3 rounded-lg border border-[var(--color-border)] p-4">
                <Link
                  to={workspaceUrl(workspace.directory)}
                  className="block rounded-md hover:bg-[var(--color-hover)] focus-visible:outline-2"
                >
                  <h2 className="break-all font-semibold">{workspaceName(workspace)}</h2>
                  <p className="break-all font-mono text-sm">{workspace.directory}</p>
                  <dl className="mt-3 grid gap-3 break-words text-sm sm:grid-cols-4">
                    <div>
                      <dt>Agent machine</dt>
                      <dd>{workspace.machine || 'Not assigned'}</dd>
                    </div>
                    <div>
                      <dt>Sessions</dt>
                      <dd>{workspace.sessions.length} recorded</dd>
                    </div>
                    <div>
                      <dt>Last activity</dt>
                      <dd>{latest?.endedAt || latest?.launchedAt || 'Not recorded'}</dd>
                    </div>
                    <div>
                      <dt>Last outcome</dt>
                      <dd>{latest?.summary || latest?.status || 'No recorded outcome'}</dd>
                    </div>
                  </dl>
                </Link>
                {workspace.error && (
                  <>
                    <p role="alert" className="break-words">
                      {errorMessage.includes(workspace.directory)
                        ? errorMessage
                        : `${workspace.directory}: ${errorMessage}`}
                    </p>
                    <Button
                      variant="outline"
                      disabled={removing !== null}
                      onClick={async () => {
                        await paintPending(() => {
                          setRemoving(workspace.directory);
                          setRemoveError('');
                        });
                        try {
                          await host.workbench!.forget(workspace.directory);
                          await query.refetch();
                        } catch (e) {
                          setRemoveError(workbenchErrorMessage(e));
                        } finally {
                          setRemoving(null);
                        }
                      }}
                    >
                      {removing === workspace.directory ? 'Removing…' : 'Remove from Workbench'}
                    </Button>
                    <p className="text-sm text-[var(--color-muted-foreground)]">
                      Removes this list entry only. Project files are kept.
                    </p>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </PageShell>
  );
}
