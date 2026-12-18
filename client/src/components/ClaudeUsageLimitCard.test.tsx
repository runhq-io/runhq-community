// @vitest-environment jsdom
/**
 * The job chat's usage card over a fake workspace bridge: the limit and its
 * reset, the way on the account pool offers (switch / add / ask an admin),
 * and "Retry now" for the message the server holds.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { useConnectionStore } from '@runhq/ui';
import type { ClaudeAccountsSnapshot } from '@runhq/server-protocol';
import { ClaudeUsageLimitCard } from './ClaudeUsageLimitCard';

const inHours = (h: number) => new Date(Date.now() + h * 3_600_000 + 30_000).toISOString();
const HIT = { rateLimitType: 'five_hour', label: 'Session', resetsAt: inHours(2) };

function pool(over: Partial<ClaudeAccountsSnapshot> = {}): ClaudeAccountsSnapshot {
  return {
    accounts: [
      { id: 'acct_aaaaaaaaaaaaaaaa', email: 'a@example.com', displayName: null, organizationName: null, subscriptionType: 'max', rateLimitTier: null, active: true, health: 'ok', healthDetail: null, usageReadAt: null, addedAt: '2026-10-01T00:00:00Z', windows: [{ kind: 'session', label: 'Session', percent: 100, resetsAt: HIT.resetsAt }] },
      { id: 'acct_bbbbbbbbbbbbbbbb', email: 'b@example.com', displayName: null, organizationName: null, subscriptionType: 'max', rateLimitTier: null, active: false, health: 'ok', healthDetail: null, usageReadAt: null, addedAt: '2026-10-02T00:00:00Z', windows: [{ kind: 'session', label: 'Session', percent: 12, resetsAt: null }] },
    ],
    settings: { autoSwitch: false, thresholdPercent: 99 },
    lastSwitch: null,
    add: { phase: 'idle' },
    liveUnmanaged: null,
    ...over,
  };
}

let accounts: { get: ReturnType<typeof vi.fn>; activate: ReturnType<typeof vi.fn>; onChanged: () => () => void };
let claudeCode: { retryHeld: ReturnType<typeof vi.fn> };

beforeEach(() => {
  accounts = { get: vi.fn().mockResolvedValue(pool()), activate: vi.fn().mockResolvedValue(pool()), onChanged: () => () => undefined };
  claudeCode = { retryHeld: vi.fn().mockResolvedValue({ success: true }) };
  (window as unknown as { server: unknown }).server = { claudeAccounts: accounts, claudeCode, connection: { onConnected: () => () => undefined } };
  useConnectionStore.setState({ serverId: 'ws_1' } as never);
});

const Where: React.FC = () => <div data-testid="where">{useLocation().pathname + useLocation().search}</div>;
function renderCard(held = 1) {
  return render(
    <MemoryRouter initialEntries={['/server/ws_1/project/p/jobs/j']}>
      <Routes>
        <Route path="*" element={<><ClaudeUsageLimitCard instanceId="inst-1" hit={HIT} held={held} /><Where /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ClaudeUsageLimitCard', () => {
  it('names the limit, who hit it and when it resets — and offers the account with room', async () => {
    renderCard();
    expect(await screen.findByText('Switch to b@example.com')).toBeTruthy();
    const card = screen.getByTestId('claude-usage-limit');
    expect(card.textContent).toContain('Session limit reached');
    expect(card.textContent).toContain('on a@example.com');
    expect(card.textContent).toContain('resets in 2h');
    expect(card.textContent).toContain('Your message goes out again once it switches.');
    fireEvent.click(screen.getByText('Switch to b@example.com'));
    await waitFor(() => expect(accounts.activate).toHaveBeenCalledWith('acct_bbbbbbbbbbbbbbbb'));
  });

  it('says the pool is already moving when auto-switch is on', async () => {
    accounts.get.mockResolvedValue(pool({ settings: { autoSwitch: true, thresholdPercent: 99 } }));
    renderCard();
    expect(await screen.findByText(/Moving to b@example\.com/)).toBeTruthy();
    expect(screen.queryByText('Switch to b@example.com')).toBeNull();
  });

  it('with no account left, leads to Server settings › Inference', async () => {
    const spent = pool();
    spent.accounts[1].windows = [{ kind: 'weekly', label: 'Weekly', percent: 100, resetsAt: null }];
    accounts.get.mockResolvedValue(spent);
    renderCard();
    expect(await screen.findByText(/^Every Claude account is at its limit\./)).toBeTruthy();
    fireEvent.click(screen.getByText('Add a Claude account'));
    expect(screen.getByTestId('where').textContent).toBe('/server/ws_1/settings?section=inference');
  });

  it('tells someone who cannot manage accounts to ask an admin', async () => {
    accounts.get.mockRejectedValue(Object.assign(new Error('Permission denied'), { status: 403 }));
    renderCard();
    expect(await screen.findByText(/A workspace admin can add another Claude account/)).toBeTruthy();
    expect(screen.queryByText('Add a Claude account')).toBeNull();
  });

  it('"Retry now" sends the held message at once — offered only when one is held', async () => {
    renderCard(1);
    fireEvent.click(await screen.findByText('Retry now'));
    await waitFor(() => expect(claudeCode.retryHeld).toHaveBeenCalledWith('inst-1'));
    renderCard(0);
    expect(screen.getAllByText('Retry now')).toHaveLength(1);
  });
});
