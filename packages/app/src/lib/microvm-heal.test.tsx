// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { QueryClient } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { useAuthExpired, useLostKeyVm } from './auth-signal';
import type { ConsoleHost } from './host';
import { handleAuthShapedError, registerAuthHeal, retryAfterRecovery } from './microvm-heal';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('says which VM has the lost key, and asks the host again after the recovery', async () => {
  const healCredentials = vi.fn<() => Promise<boolean>>();
  const invalidateQueries = vi.fn(async () => undefined);
  const host = {
    getConfig: async () => ({ clusters: [{ id: 'microvm-dev' }], selectedClusterId: 'microvm-dev' }),
    vm: { instance: () => ({ healCredentials }) },
  };
  registerAuthHeal(host as unknown as ConsoleHost, { invalidateQueries } as unknown as QueryClient);
  const seen = { expired: false, vm: null as string | null };
  function Seen() {
    seen.expired = useAuthExpired();
    seen.vm = useLostKeyVm();
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(() => root.render(<Seen />));

  // What Tauri rejects with is the plain text.
  healCredentials.mockRejectedValueOnce('server-has-keys');
  await act(async () => handleAuthShapedError());
  await vi.waitFor(() => expect(seen).toEqual({ expired: true, vm: 'dev' }));

  await act(() => retryAfterRecovery());
  expect(seen).toEqual({ expired: false, vm: null });
  expect(invalidateQueries).toHaveBeenCalledTimes(1);

  // Without waiting, although the last try was a moment ago.
  healCredentials.mockResolvedValueOnce(true);
  await act(async () => handleAuthShapedError());
  await vi.waitFor(() => expect(invalidateQueries).toHaveBeenCalledTimes(2));
  expect(seen.expired).toBe(false);
  await act(() => root.unmount());
});
