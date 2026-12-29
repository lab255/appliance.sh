// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MotionProvider } from '../motion-provider.js';
import { ToastProvider, useToast } from './toast.js';

let toast: ReturnType<typeof useToast>['toast'];
function Page() {
  ({ toast } = useToast());
  return null;
}
const open = () =>
  render(
    <MotionProvider>
      <ToastProvider>
        <Page />
      </ToastProvider>
    </MotionProvider>
  );

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('dismisses a toast after four seconds, and an error after eight', async () => {
  open();
  act(() => {
    toast('Saved');
    toast('Failed', { variant: 'error' });
  });
  await act(() => vi.advanceTimersByTimeAsync(3900));
  expect(screen.queryByText('Saved')).not.toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(screen.queryByText('Saved')).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(screen.queryByText('Failed')).not.toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(screen.queryByText('Failed')).toBeNull();
});

it('leaves no timer once it is gone, nor starts one for a toast that comes later', () => {
  const { unmount } = open();
  act(() => toast('Saved'));
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
  toast('Saved later');
  expect(vi.getTimerCount()).toBe(0);
});
