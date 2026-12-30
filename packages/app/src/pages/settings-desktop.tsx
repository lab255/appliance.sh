import * as React from 'react';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { SectionCard } from '@/components/ui/section-card';
import type { DesktopSwitchHost, DesktopWork } from '@/lib/host';
import { paintPending } from '@/lib/paint-pending';

const WORK: Record<DesktopWork, string> = {
  deploy: 'a deploy',
  'sandbox-start': 'the start of a Sandbox',
  'cluster-change': 'a change to a cluster',
  install: 'an installation',
};

/** The way to the other desktop app of the package. Appliance itself asks once more, and switches. */
export function DesktopSwitchSection({ desktop }: { desktop: DesktopSwitchHost }) {
  const confirm = useConfirm();
  const [offered, setOffered] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [said, setSaid] = React.useState<'asked' | 'failed' | null>(null);

  React.useEffect(() => {
    let current = true;
    desktop.state().then(
      (state) => current && setOffered(state.offered),
      (error) => console.error('[settings] desktop switch unavailable', error)
    );
    return () => {
      current = false;
    };
  }, [desktop]);

  const onSwitch = async () => {
    await paintPending(() => {
      setBusy(true);
      setSaid(null);
    });
    try {
      const { work } = await desktop.state();
      if (work.length) {
        const list = new Intl.ListFormat('en').format(work.map((name) => WORK[name]));
        const goOn = await confirm({
          title: 'Switch while work is under way?',
          description: `Appliance Classic is busy with ${list}. This can stop before it is done, and you may have to start it again.`,
          confirmLabel: 'Switch anyway',
        });
        if (!goOn) return;
      }
      await desktop.ask();
      setSaid('asked');
    } catch (error) {
      console.error('[settings] desktop switch failed', error);
      setSaid('failed');
    } finally {
      setBusy(false);
    }
  };

  if (!offered) return null;
  return (
    <SectionCard title="New desktop" description="Your Sandboxes, projects and apps keep running when you switch.">
      <Button variant="outline" size="sm" disabled={busy} onClick={onSwitch}>
        Switch to Appliance…
      </Button>
      <p role="status" className="mt-3 text-xs empty:mt-0">
        {said === 'asked' ? 'Appliance asks you once more before it switches.' : null}
        {said === 'failed' ? 'The switch did not start. Quit Appliance, open it again, and try once more.' : null}
      </p>
    </SectionCard>
  );
}
