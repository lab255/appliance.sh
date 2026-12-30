import * as React from 'react';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { SectionCard } from '@/components/ui/section-card';
import type { DesktopSwitchHost, DesktopWork } from '@/lib/host';
import { paintPending } from '@/lib/paint-pending';
import { workUnderWay } from '@/lib/work-under-way';

const WORK: Record<DesktopWork, string> = {
  deploy: 'a deploy',
  'sandbox-start': 'the start of a Sandbox',
  'sandbox-delete': 'the deletion of a Sandbox',
  'cluster-change': 'a change to a cluster',
  install: 'an installation',
  'app-start': 'the start of an app',
  'app-change': 'a change to an app',
  package: 'the packaging of an app',
  'sign-in': 'a sign-in',
};

/** The way to the other desktop app of the package. Appliance itself asks once more, and switches. */
export function DesktopSwitchSection({ desktop }: { desktop: DesktopSwitchHost }) {
  const confirm = useConfirm();
  // Not before the app says so, as a button that cannot work is worse than none.
  const [offered, setOffered] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [said, setSaid] = React.useState<'asked' | 'failed' | null>(null);

  const here = React.useRef(false);

  React.useEffect(() => {
    here.current = true;
    desktop.state().then(
      (state) => here.current && setOffered(state.offered),
      (error) => console.error('[settings] desktop switch unavailable', error)
    );
    return () => {
      here.current = false;
    };
  }, [desktop]);

  const onSwitch = async () => {
    await paintPending(() => {
      setBusy(true);
      setSaid(null);
    });
    try {
      const state = await desktop.state();
      // Who has left Settings by now no longer waits for the switch.
      if (!here.current) return;
      setOffered(state.offered);
      if (!state.offered) return;
      const work = new Set([...state.work, ...workUnderWay()]);
      if (work.size) {
        const list = new Intl.ListFormat('en').format([...work].map((name) => WORK[name]));
        const goOn = await confirm({
          title: 'Switch while work is under way?',
          description: `Appliance Classic is busy with ${list}. This can stop before it is done, and you may have to start it again.`,
          confirmLabel: 'Switch anyway',
        });
        if (!goOn || !here.current) return;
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
