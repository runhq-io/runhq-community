// @vitest-environment jsdom
/**
 * Regression: BrowserPane must keep the probe-first readiness loop engaged on
 * initial mount.
 *
 * Real-world failure: project workspace opens with a persisted browser tab
 * (e.g. http://localhost:3000) before its terminal start-command has actually
 * bound to the port. usePreviewRetry's probe-first effect engages on mount
 * (status='starting' → overlay covers iframe → probe loop polls
 * /__preview/health). When the dev server eventually binds, the probe flips
 * ready and the iframe is reloaded with the proxied URL.
 *
 * But BrowserPane also runs a "Reset when home URL changes" effect that calls
 * resetRetry() whenever homeUrl is truthy. Effects fire in declaration order,
 * and hook-internal effects fire BEFORE component-body effects. So on first
 * mount the order is:
 *   1. usePreviewRetry's probe-first useEffect → engage() → status='starting'
 *   2. BrowserPane's reset useEffect           → resetRetry() → status='idle'
 *
 * Step 2 immediately cancels step 1: timers cleared, generation bumped, status
 * back to 'idle'. The user is left looking at the initial iframe load — which
 * was a 302/refused page because the dev server hadn't been ready — with no
 * overlay and no further detection. When the backend later comes up, nothing
 * notices.
 *
 * This test asserts that after BrowserPane mounts with hasStartCommand=true
 * and a homeUrl, the probe is actually fired. On master this fails because the
 * reset effect cancels the engagement before any probe is dispatched.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { BrowserPane } from './BrowserPane';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  delete (window as any).server;
  vi.useRealTimers();
});

function installServerStub(probeReady: (port: number) => Promise<boolean>) {
  (window as any).server = {
    toProxyUrl: (u: string) => u,
    previewHealth: probeReady,
    connection: { onTokenRefreshed: () => () => {} },
    instance: { onClosed: () => () => {} },
    terminal: { onExit: () => () => {} },
  };
}

describe('BrowserPane probe-first engagement', () => {
  it('actually probes on mount when hasStartCommand is true and homeUrl is set', async () => {
    vi.useFakeTimers();
    const probeReady = vi.fn().mockResolvedValue(false);
    installServerStub(probeReady);

    const terminalSessionsRef = { current: [{ instanceId: 'i1', commandId: 'c1' }] };

    render(
      <BrowserPane
        entryId="e1"
        homeUrl="http://localhost:3000"
        channelId="proj1"
        hasStartCommand={true}
        terminalSessionsRef={terminalSessionsRef as any}
      />,
    );

    // Flush the post-mount microtask queue so the probe-first useEffect has
    // run AND so any later useEffect (like BrowserPane's reset) has run too.
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    // The overlay must be visible. On master it isn't: BrowserPane's reset
    // effect fires AFTER the hook's engage effect and stomps status back to
    // 'idle', so PreviewStartingOverlay returns null and the broken iframe is
    // exposed.
    expect(screen.queryByText('previewStartingTitle')).not.toBeNull();

    // The probe must have been dispatched at least once.
    expect(probeReady).toHaveBeenCalledWith(3000);

    // And the loop must keep running. After the first backoff window expires
    // the probe should fire again. On master gen was bumped and timers were
    // cleared by the reset, so no follow-up probe ever happens.
    const callsAfterFirst = probeReady.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(probeReady.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });
});
