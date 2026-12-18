// @vitest-environment jsdom
/**
 * Diagnostics card for the PR Preview settings sub-tab (Task 12). Consumes
 * Task 10's `GET .../preview/diagnostics` (last boot report, empty shape
 * discriminated via `kind === null`) and `POST .../preview/restart`.
 */
import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react';
import type { PreviewBootReport } from '@runhq/server-protocol';
import { PreviewDiagnosticsCard } from './PreviewDiagnosticsCard';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function stubServer() {
  (window as any).server = { connection: {
    serverUrl: 'http://test-server',
    getToken: () => 'test-token',
    buildUrl: (path: string) => `http://test-server${path}`,
    getHeaders: (contentType?: string) => ({
      Authorization: 'Bearer test-token',
      ...(contentType ? { 'Content-Type': contentType } : {}),
    }),
  } };
}

function jsonResponse(body: any, status = 200) {
  return Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve('') } as Response);
}

const EMPTY_REPORT = { projectId: 'p1', kind: null, startedAt: null, finishedAt: null, ok: null, stages: [] };

const FAILED_REPORT: PreviewBootReport = {
  projectId: 'p1',
  kind: 'baseline',
  startedAt: 1_000,
  finishedAt: 2_000,
  ok: false,
  stages: [
    { stage: 'resolve_branch', status: 'pass', at: 1_000 },
    { stage: 'worktree', status: 'pass', at: 1_200 },
    {
      stage: 'start_command',
      status: 'fail',
      at: 1_800,
      error: 'command exited with code 1',
      outputTail: 'npm ERR! missing script: start\nnpm ERR! full log',
    },
  ],
};

describe('PreviewDiagnosticsCard', () => {
  it('renders the empty state when no boot has happened yet', async () => {
    stubServer();
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/preview/diagnostics')) return jsonResponse({ success: true, data: EMPTY_REPORT });
      return jsonResponse({ success: true, data: null });
    }));

    render(<PreviewDiagnosticsCard projectId="p1" />);
    await waitFor(() => expect(screen.getByText('No preview boots yet.')).toBeTruthy());
  });

  it('renders a failed report: stage icons, the failing stage\'s error, and its tail after expanding', async () => {
    stubServer();
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/preview/diagnostics')) return jsonResponse({ success: true, data: FAILED_REPORT });
      return jsonResponse({ success: true, data: null });
    }));

    render(<PreviewDiagnosticsCard projectId="p1" />);
    await waitFor(() => expect(screen.getByText('command exited with code 1')).toBeTruthy());

    // Stage checklist rendered for every recorded stage.
    expect(screen.getByText('Resolve branch')).toBeTruthy();
    expect(screen.getByText('Worktree')).toBeTruthy();
    expect(screen.getByText('Start command')).toBeTruthy();

    // The tail is collapsed by default.
    expect(screen.queryByText(/npm ERR! missing script/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /output/i }));
    expect(screen.getByText(/npm ERR! missing script/)).toBeTruthy();
  });

  it('POSTs to the restart endpoint when "Restart preview" is clicked', async () => {
    stubServer();
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string, init?: any) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url: String(url), method });
      if (String(url).includes('/preview/restart')) return jsonResponse({ success: true });
      if (String(url).includes('/preview/diagnostics')) return jsonResponse({ success: true, data: EMPTY_REPORT });
      return jsonResponse({ success: true, data: null });
    }));

    render(<PreviewDiagnosticsCard projectId="p1" />);
    await waitFor(() => expect(screen.getByText('No preview boots yet.')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /restart preview/i }));

    await waitFor(() => expect(calls.some((c) => c.url.includes('/preview/restart') && c.method === 'POST')).toBe(true));
  });

  it('disables the restart button while the restart + refetch is in flight', async () => {
    stubServer();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/preview/restart')) return jsonResponse({ success: true });
      if (String(url).includes('/preview/diagnostics')) return jsonResponse({ success: true, data: EMPTY_REPORT });
      return jsonResponse({ success: true, data: null });
    }));

    render(<PreviewDiagnosticsCard projectId="p1" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const btn = screen.getByRole('button', { name: /restart preview/i }) as HTMLButtonElement;
    await act(async () => { fireEvent.click(btn); await vi.advanceTimersByTimeAsync(0); });
    expect(btn.disabled).toBe(true);

    // After the 3s post-restart refetch delay elapses, it re-enables.
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(btn.disabled).toBe(false);
  });

  it('re-enables the Restart button for the NEW project immediately after switching mid-restart, before the 3s delay elapses', async () => {
    // The settings host renders this card without a remounting key as the user
    // switches projects, so the same hook instance carries over. Without the
    // fix, the p1 restart's `restarting=true` would never be cleared once its
    // timer is cancelled by the project switch, permanently disabling p2's
    // (and every subsequent project's) Restart button.
    stubServer();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/preview/restart')) return jsonResponse({ success: true });
      if (String(url).includes('/preview/diagnostics')) return jsonResponse({ success: true, data: EMPTY_REPORT });
      return jsonResponse({ success: true, data: null });
    }));

    const { rerender } = render(<PreviewDiagnosticsCard projectId="p1" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const btn = () => screen.getByRole('button', { name: /restart preview/i }) as HTMLButtonElement;
    await act(async () => { fireEvent.click(btn()); await vi.advanceTimersByTimeAsync(0); });
    expect(btn().disabled).toBe(true);

    // Switch to a different project before the 3s delay elapses.
    rerender(<PreviewDiagnosticsCard projectId="p2" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(btn().disabled).toBe(false);
  });
});
