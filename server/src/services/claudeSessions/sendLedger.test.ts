import { describe, it, expect, vi } from 'vitest';
import { SendLedger, isClientMessageId, type SendOutcome } from './sendLedger.js';

const ID = '0e00000e-0000-4000-8000-000000000000';

describe('SendLedger', () => {
  it('delivers a named send once; a retry hears the first outcome', async () => {
    const ledger = new SendLedger();
    const deliver = vi.fn((): SendOutcome => ({ success: true, delivered: 'process' }));
    const failure = (err: unknown): SendOutcome => ({ success: false, error: String(err) });

    const first = await ledger.deliverOnce('inst-1', ID, deliver, failure);
    const retry = await ledger.deliverOnce('inst-1', ID, deliver, failure);

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ success: true, delivered: 'process' });
    expect(retry).toBe(first);
    expect(await ledger.recall('inst-1', ID)).toBe(first);
  });

  it('a retry that arrives while the first delivery is still under way waits for it', async () => {
    const ledger = new SendLedger();
    let finish!: (o: SendOutcome) => void;
    const deliver = vi.fn(() => new Promise<SendOutcome>((resolve) => { finish = resolve; }));
    const failure = (): SendOutcome => ({ success: false });

    const first = ledger.deliverOnce('mirror-1', ID, deliver, failure);
    const retry = ledger.recall('mirror-1', ID);
    expect(retry).toBeDefined();
    finish({ success: true, delivered: 'chat', instanceId: 'proc-1' });

    expect(await first).toEqual({ success: true, delivered: 'chat', instanceId: 'proc-1' });
    expect(await retry).toEqual({ success: true, delivered: 'chat', instanceId: 'proc-1' });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('remembers a failure too, thrown or returned', async () => {
    const ledger = new SendLedger();
    const failure = (err: unknown): SendOutcome => ({ success: false, error: (err as Error).message });
    const outcome = await ledger.deliverOnce('inst-1', ID, () => { throw new Error('blocked'); }, failure);
    expect(outcome).toEqual({ success: false, error: 'blocked' });
    const again = vi.fn((): SendOutcome => ({ success: true }));
    expect(await ledger.deliverOnce('inst-1', ID, again, failure)).toEqual({ success: false, error: 'blocked' });
    expect(again).not.toHaveBeenCalled();
  });

  it('keys by session and name', async () => {
    const ledger = new SendLedger();
    const deliver = vi.fn((): SendOutcome => ({ success: true }));
    const failure = (): SendOutcome => ({ success: false });
    await ledger.deliverOnce('inst-1', ID, deliver, failure);
    await ledger.deliverOnce('inst-2', ID, deliver, failure);
    await ledger.deliverOnce('inst-1', '0e000014-0000-4000-8000-000000000000', deliver, failure);
    expect(deliver).toHaveBeenCalledTimes(3);
  });

  it('forgets outcomes past their time, and the oldest beyond its size', () => {
    let now = 0;
    const ledger = new SendLedger({ ttlMs: 1_000, maxEntries: 2, now: () => now });
    const ok = (): SendOutcome => ({ success: true });
    void ledger.deliverOnce('s', 'a', ok, ok);
    now = 500;
    void ledger.deliverOnce('s', 'b', ok, ok);
    void ledger.deliverOnce('s', 'c', ok, ok);
    expect(ledger.recall('s', 'a')).toBeUndefined();
    expect(ledger.recall('s', 'b')).toBeDefined();
    now = 1_600;
    expect(ledger.recall('s', 'b')).toBeUndefined();
    expect(ledger.recall('s', 'c')).toBeUndefined();
  });
});

describe('isClientMessageId', () => {
  it('takes a UUID and nothing else', () => {
    expect(isClientMessageId(ID)).toBe(true);
    expect(isClientMessageId(ID.toUpperCase())).toBe(true);
    expect(isClientMessageId('not-a-uuid')).toBe(false);
    expect(isClientMessageId(`${ID}\n{"type":"user"}`)).toBe(false);
    expect(isClientMessageId(42)).toBe(false);
  });
});
