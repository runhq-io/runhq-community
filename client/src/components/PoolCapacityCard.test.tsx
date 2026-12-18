// @vitest-environment jsdom
/**
 * The card while the RunHQ pool has no room for a Codex turn: the server's
 * sentence, that the message goes out again by itself, and "Retry now".
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { PoolCapacityCard } from './PoolCapacityCard';

const CAPACITY = 'RunHQ pool’s ChatGPT accounts are at capacity.';
let claudeCode: { retryHeld: ReturnType<typeof vi.fn> };

beforeEach(() => {
  claudeCode = { retryHeld: vi.fn().mockResolvedValue({ success: true }) };
  (window as unknown as { server: unknown }).server = { claudeCode };
});

describe('PoolCapacityCard', () => {
  it('says the pool is at capacity and that the held message goes out by itself; Retry now sends it', async () => {
    render(<PoolCapacityCard instanceId="inst-1" message={CAPACITY} held={1} />);
    const card = screen.getByTestId('pool-capacity');
    expect(card.textContent).toContain(CAPACITY);
    expect(card.textContent).toContain('Your message goes out again by itself once there is room.');
    expect(card.textContent).not.toMatch(/Claude account/);
    fireEvent.click(screen.getByText('Retry now'));
    await waitFor(() => expect(claudeCode.retryHeld).toHaveBeenCalledWith('inst-1'));
  });

  it('says why when there was nothing to send again', async () => {
    claudeCode.retryHeld.mockResolvedValue({ success: false, error: 'Nothing to send again — type a message to carry on.' });
    render(<PoolCapacityCard instanceId="inst-1" message={CAPACITY} held={1} />);
    fireEvent.click(screen.getByText('Retry now'));
    expect((await screen.findByRole('alert')).textContent).toBe('Nothing to send again — type a message to carry on.');
  });

  it('a replay (nothing held) is only the sentence', () => {
    render(<PoolCapacityCard instanceId="inst-1" message={CAPACITY} held={0} />);
    expect(screen.queryByText('Retry now')).toBeNull();
  });
});
