import { describe, it, expect, vi } from 'vitest';
import { ClientToolBridge } from './ClientToolBridge.js';

const call = { turnId: 't1', toolUseId: 'tu1', name: 'navigate', input: { target: { kind: 'dashboard' } } };

describe('ClientToolBridge', () => {
  it('sends the tool call to the one client and resolves with its result', async () => {
    const sendToClient = vi.fn(() => true);
    const bridge = new ClientToolBridge({ sendToClient, timeoutMs: 1000 });
    const p = bridge.request('c1', call);
    expect(sendToClient).toHaveBeenCalledWith('c1', {
      type: 'assistant:tool_call', turnId: 't1', toolUseId: 'tu1', name: 'navigate', input: call.input,
    });
    expect(bridge.resolve('t1', 'tu1', { ok: true, result: { opened: true } })).toBe(true);
    await expect(p).resolves.toEqual({ ok: true, result: { opened: true } });
    expect(bridge.pendingCount).toBe(0);
  });

  it('ignores a result for a call nobody is waiting on', () => {
    const bridge = new ClientToolBridge({ sendToClient: () => true });
    expect(bridge.resolve('nope', 'x', { ok: true, result: null })).toBe(false);
  });

  it('fails immediately when the client is not connected', async () => {
    const bridge = new ClientToolBridge({ sendToClient: () => false });
    await expect(bridge.request('gone', call)).resolves.toEqual({
      ok: false, result: { error: 'The browser that sent this request is no longer connected.' },
    });
    expect(bridge.pendingCount).toBe(0);
  });

  it('times out and then drops a late result', async () => {
    vi.useFakeTimers();
    try {
      const bridge = new ClientToolBridge({ sendToClient: () => true, timeoutMs: 5_000 });
      const p = bridge.request('c1', call);
      vi.advanceTimersByTime(5_000);
      await expect(p).resolves.toEqual({
        ok: false, result: { error: 'The browser did not answer within 5s — is the tab still open?' },
      });
      expect(bridge.resolve('t1', 'tu1', { ok: true, result: 'late' })).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps concurrent calls of one turn apart', async () => {
    const bridge = new ClientToolBridge({ sendToClient: () => true });
    const a = bridge.request('c1', { ...call, toolUseId: 'a' });
    const b = bridge.request('c1', { ...call, toolUseId: 'b' });
    bridge.resolve('t1', 'b', { ok: true, result: 'B' });
    bridge.resolve('t1', 'a', { ok: true, result: 'A' });
    await expect(a).resolves.toEqual({ ok: true, result: 'A' });
    await expect(b).resolves.toEqual({ ok: true, result: 'B' });
  });
});
