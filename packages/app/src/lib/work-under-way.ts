import type { DesktopWork } from './host';

const underWay: DesktopWork[] = [];

/**
 * For work that a page does in more than one step. It goes on when the page is
 * left, and stops in the middle when the app ends. A single command of the
 * desktop app counts by itself: see src-tauri/src/switch.rs.
 * Returns what ends it. Ending it twice is fine.
 */
export function beginWork(work: DesktopWork): () => void {
  underWay.push(work);
  let ended = false;
  return () => {
    if (!ended) underWay.splice(underWay.indexOf(work), 1);
    ended = true;
  };
}

export const workUnderWay = (): readonly DesktopWork[] => underWay;
