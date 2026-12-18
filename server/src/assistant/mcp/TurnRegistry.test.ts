import { describe, it, expect } from 'vitest';
import type { EngineTurn } from '../engines/AssistantEngine.js';
import { TurnRegistry, ASSISTANT_TURN_HEADER } from './TurnRegistry.js';

function makeTurn(turnId = 'turn_1'): EngineTurn {
  return {
    turnId,
    system: 'sys',
    messages: [],
    tools: [],
    call: async () => ({ ok: true, result: null }),
    emit: () => {},
    attachments: [],
    sessionId: null,
    rememberSession: () => {},
    cwd: null,
    signal: new AbortController().signal,
  };
}

describe('TurnRegistry', () => {
  it('exports the header the shim authenticates with', () => {
    expect(ASSISTANT_TURN_HEADER).toBe('x-runhq-assistant-turn');
  });

  it('open() returns the turn id as the handle and a distinct 32-byte hex token per turn', () => {
    const registry = new TurnRegistry();
    const a = registry.open(makeTurn('turn_a'));
    const b = registry.open(makeTurn('turn_b'));
    expect(a.handle).toBe('turn_a');
    expect(b.handle).toBe('turn_b');
    expect(a.token).toMatch(/^[0-9a-f]{64}$/);
    expect(b.token).toMatch(/^[0-9a-f]{64}$/);
    expect(a.token).not.toBe(b.token);
  });

  it('get() returns the turn for the right token and null for a wrong one', () => {
    const registry = new TurnRegistry();
    const turn = makeTurn();
    const { handle, token } = registry.open(turn);
    expect(registry.get(handle, token)).toBe(turn);
    expect(registry.get(handle, token.replace(/./, (ch) => (ch === '0' ? '1' : '0')))).toBeNull();
    // A token of a different length must not crash timingSafeEqual.
    expect(registry.get(handle, 'short')).toBeNull();
    expect(registry.get(handle, '')).toBeNull();
  });

  it('get() returns null for an unknown turn id', () => {
    const registry = new TurnRegistry();
    const { token } = registry.open(makeTurn());
    expect(registry.get('nope', token)).toBeNull();
  });

  it('get() returns null once the turn is closed', () => {
    const registry = new TurnRegistry();
    const { handle, token } = registry.open(makeTurn());
    registry.close(handle);
    expect(registry.get(handle, token)).toBeNull();
  });

  it('get() returns null once the ttl has elapsed', () => {
    let now = 1_000;
    const registry = new TurnRegistry({ ttlMs: 500, now: () => now });
    const { handle, token } = registry.open(makeTurn());
    now = 1_499;
    expect(registry.get(handle, token)).not.toBeNull();
    now = 1_500;
    expect(registry.get(handle, token)).toBeNull();
  });

  it('re-opening the same turn id replaces the token: the old one stops working', () => {
    const registry = new TurnRegistry();
    const first = registry.open(makeTurn('turn_1'));
    const second = registry.open(makeTurn('turn_1'));
    expect(registry.get('turn_1', first.token)).toBeNull();
    expect(registry.get('turn_1', second.token)).not.toBeNull();
  });

  it('uses the injected token source', () => {
    const registry = new TurnRegistry({ randomToken: () => 'a'.repeat(64) });
    expect(registry.open(makeTurn()).token).toBe('a'.repeat(64));
  });

  describe('lanes — one credential for a process that runs many turns', () => {
    it('mintLane() keeps the caller\'s handle and mints the token from the same source as turns', () => {
      const registry = new TurnRegistry({ randomToken: () => 'b'.repeat(64) });
      expect(registry.mintLane('session-1')).toEqual({ handle: 'session-1', token: 'b'.repeat(64) });
    });

    it('open(turn, lane) keys the entry by the lane, under the lane\'s token — not the turn id', () => {
      const registry = new TurnRegistry();
      const lane = registry.mintLane('session-1');
      const turn = makeTurn('turn_1');
      expect(registry.open(turn, lane)).toEqual(lane);
      expect(registry.get('session-1', lane.token)).toBe(turn);
      expect(registry.get('turn_1', lane.token)).toBeNull();
    });

    it('re-opening the lane for the next turn points the same credential at the new turn', () => {
      const registry = new TurnRegistry();
      const lane = registry.mintLane('session-1');
      const first = makeTurn('turn_1');
      const second = makeTurn('turn_2');
      registry.open(first, lane);
      registry.close(lane.handle);
      // Between turns the process's credential resolves to nothing.
      expect(registry.get(lane.handle, lane.token)).toBeNull();
      registry.open(second, lane);
      expect(registry.get(lane.handle, lane.token)).toBe(second);
    });

    it('a lane\'s token is its own: another lane\'s token, or a turn token, does not open it', () => {
      const registry = new TurnRegistry();
      const a = registry.mintLane('session-a');
      const b = registry.mintLane('session-b');
      registry.open(makeTurn('turn_a'), a);
      registry.open(makeTurn('turn_b'), b);
      const plain = registry.open(makeTurn('turn_c'));
      expect(registry.get('session-a', b.token)).toBeNull();
      expect(registry.get('session-a', plain.token)).toBeNull();
      expect(registry.get('session-a', a.token)?.turnId).toBe('turn_a');
    });
  });
});
