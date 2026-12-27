// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordAppStopStart, renderAppWindow, type RuntimeAppWindowDescriptor } from './app-window';

const running: RuntimeAppWindowDescriptor = {
  appId: 'journal',
  target: 'local',
  name: 'Journal',
  version: '1.2.0',
  license: 'MIT',
  ui: { type: 'web', port: 'web' },
  state: 'running',
  url: 'http://127.0.0.1:20421/',
  hostPort: 20421,
  egressHostCount: 2,
};

afterEach(() => {
  vi.restoreAllMocks();
  document.head.replaceChildren();
  document.body.replaceChildren();
  window.localStorage.clear();
});

describe('app window document', () => {
  it('pins the iframe sandbox and exact wrapper CSP', () => {
    const root = document.createElement('div');
    document.body.append(root);
    renderAppWindow(root, running);

    expect(root.querySelector('iframe')?.getAttribute('sandbox')).toBe(
      'allow-downloads allow-forms allow-modals allow-popups allow-scripts allow-same-origin'
    );
    expect(document.head.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]')?.content).toBe(
      "default-src 'none'; frame-src http://127.0.0.1:20421; connect-src ipc: http://ipc.localhost; script-src 'self'; style-src 'unsafe-inline'; img-src data:"
    );
    expect(root.querySelector('footer')).toMatchObject({
      role: 'status',
      ariaLive: 'polite',
      ariaAtomic: 'true',
    });
    expect(root.querySelector('.appliance-app-status__dot')).not.toBeNull();
  });

  it('shows an inline error and restores Reopen after a rejected attempt', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    renderAppWindow(
      root,
      { ...running, state: 'exited', exitCode: 7 },
      { reopen: vi.fn().mockRejectedValue(new Error('restart failed')) }
    );

    const button = root.querySelector('button')!;
    button.click();
    expect(button.textContent).toBe('Reopening…');
    expect(button.getAttribute('aria-busy')).toBe('true');
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toBe('restart failed'));
    expect(button.textContent).toBe('Reopen');
    expect(button.hasAttribute('aria-busy')).toBe(false);
  });

  it('shows a Tauri invoke string rejection after a rejected Reopen attempt', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const root = document.createElement('div');
    document.body.append(root);
    renderAppWindow(root, { ...running, state: 'exited', exitCode: 7 }, { reopen: vi.fn().mockRejectedValue('boom') });

    root.querySelector('button')!.click();
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toBe('boom'));
  });

  it('does not start Reopen work if the wrapper is disposed during acknowledgment', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const reopen = vi.fn().mockResolvedValue(running);
    const dispose = renderAppWindow(root, { ...running, state: 'exited' }, { reopen });
    root.querySelector('button')!.click();
    expect(reopen).not.toHaveBeenCalled();
    dispose();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(reopen).not.toHaveBeenCalled();
  });

  it('distinguishes normal stops, nonzero exits, and failures', () => {
    const copies = [
      [{ ...running, state: 'exited' as const, exitCode: 0 }, 'Journal has stopped.'],
      [{ ...running, state: 'exited' as const, exitCode: 17 }, 'Journal stopped (exit code 17).'],
      [{ ...running, state: 'failed' as const, exitCode: 70 }, 'Journal failed (exit code 70).'],
    ] as const;
    for (const [descriptor, expected] of copies) {
      const root = document.createElement('div');
      document.body.replaceChildren(root);
      renderAppWindow(root, descriptor);
      expect(root.querySelector('.appliance-app-exited p')?.textContent).toBe(expected);
      document.head.replaceChildren();
    }
  });

  it('records iframe load as app_open_ttv with its launch kind', () => {
    const metric = vi.fn();
    vi.spyOn(Date, 'now').mockReturnValue(1_250);
    const root = document.createElement('div');
    document.body.append(root);
    renderAppWindow(root, { ...running, openMetric: { kind: 'warm', startedAtMs: 1_000 } }, { metric });

    root.querySelector('iframe')!.dispatchEvent(new Event('load'));
    expect(metric).toHaveBeenCalledWith({
      name: 'app_open_ttv',
      appId: 'journal',
      durationMs: 250,
      kind: 'warm',
    });
  });

  it('records stop-to-exited after the exited page paints', () => {
    const metric = vi.fn();
    vi.spyOn(Date, 'now').mockReturnValue(1_250);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    recordAppStopStart('journal', 1_000);
    const root = document.createElement('div');
    document.body.append(root);

    renderAppWindow(root, { ...running, state: 'exited', exitCode: 0 }, { metric });

    expect(metric).toHaveBeenCalledWith({
      name: 'app_stop_ttx',
      appId: 'journal',
      durationMs: 250,
    });
  });

  describe('once its app has ended', () => {
    const shown = () => document.querySelector('iframe')?.getAttribute('src') ?? null;
    const open = (options: { status: () => unknown; reopen?: () => unknown }, state: 'running' | 'exited') => {
      vi.useFakeTimers();
      const root = document.createElement('div');
      document.body.append(root);
      return renderAppWindow(root, { ...running, state }, options as Parameters<typeof renderAppWindow>[2]);
    };
    afterEach(() => void vi.useRealTimers());

    it('does not load the page because the app runs again', async () => {
      const status = vi.fn().mockResolvedValue({ ...running, state: 'exited', exitCode: 0 });
      const dispose = open({ status }, 'running');
      expect(shown()).toBe(running.url);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(shown()).toBeNull();
      status.mockResolvedValue({ ...running, url: 'http://127.0.0.1:20422/', hostPort: 20422 });
      await vi.advanceTimersByTimeAsync(5_000);
      status.mockResolvedValue(running);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(shown()).toBeNull();
      expect(document.querySelector('button')!.textContent).toBe('Reopen');
      dispose();
    });

    it('takes a start at another address for the end of this one', async () => {
      const status = vi.fn().mockResolvedValue({ ...running, url: 'http://127.0.0.1:20422/', hostPort: 20422 });
      const dispose = open({ status }, 'running');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(shown()).toBeNull();
      expect(document.querySelector('.appliance-app-exited p')!.textContent).toBe('Journal has stopped.');
      dispose();
    });

    it('is not changed by a status from before, and loads what Reopen returned', async () => {
      const answer: Array<(next: unknown) => void> = [];
      const status = vi.fn(() => new Promise((resolve) => answer.push(resolve)));
      const reopen = vi.fn().mockResolvedValue({ ...running, url: 'http://127.0.0.1:20423/', hostPort: 20423 });
      const dispose = open({ status, reopen }, 'running');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(answer).toHaveLength(3);
      answer[0]!({ ...running, state: 'exited' });
      await vi.advanceTimersByTimeAsync(0);
      expect(shown()).toBeNull();
      answer[1]!(running);
      await vi.advanceTimersByTimeAsync(0);
      expect(shown()).toBeNull();
      document.querySelector('button')!.click();
      await vi.advanceTimersByTimeAsync(500);
      expect(shown()).toBe('http://127.0.0.1:20423/');
      answer[2]!({ ...running, state: 'exited' });
      await vi.advanceTimersByTimeAsync(0);
      expect(shown()).toBe('http://127.0.0.1:20423/');
      dispose();
    });
  });

  it('tags a successful Reopen and focuses the loaded app frame', async () => {
    const metric = vi.fn();
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    const root = document.createElement('div');
    document.body.append(root);
    renderAppWindow(root, { ...running, state: 'exited', exitCode: 0 }, { reopen: async () => running, metric });

    root.querySelector('button')!.click();
    await vi.waitFor(() => expect(root.querySelector('iframe')).not.toBeNull());
    const frame = root.querySelector('iframe')!;
    expect(document.activeElement).toBe(frame);
    now = 1_200;
    frame.dispatchEvent(new Event('load'));
    expect(metric).toHaveBeenCalledWith({
      name: 'app_open_ttv',
      appId: 'journal',
      durationMs: 200,
      kind: 'reopen',
    });
  });
});
