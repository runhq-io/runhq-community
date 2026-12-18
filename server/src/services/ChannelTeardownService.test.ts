/**
 * Tests for ChannelTeardownService.
 *
 * Focus: behavioral assertions on post-state (sessions empty, MCP map empty,
 * etc.), not call-order on mocks. The point is "after teardown, the channel
 * has no live resources" — that survives implementation refactors.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ChannelTeardownService } from './ChannelTeardownService.js';
import type { Channel } from '@runhq/server-protocol';

function makeChannel(overrides?: Partial<Channel>): Channel {
  return {
    id: 'ch_test',
    serverId: 'ws_test',
    name: 'Test',
    description: null,
    type: 'agent' as any,
    enabledFeatures: ['agent'],
    previewUrl: null,
    isPrivate: false,
    projectId: null,
    categoryId: null,
    agentConfig: { runtime: 'peonbot' },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  } as Channel;
}

/**
 * Stub managers that track state. Each one records what was asked of it so
 * we can assert post-state ("no sessions remain", "no MCP entries remain").
 */
function makeStubs() {
  const sessions = new Map<string, Set<string>>(); // channelId -> sessionIds
  const openclaw = new Map<string, true>();        // channelId -> live
  const mcp = new Map<string, true>();             // channelId -> live
  const runnerState = new Map<string, { stopped: boolean; released: boolean }>();
  const events: Array<[string, ...unknown[]]> = [];

  return {
    state: { sessions, openclaw, mcp, runnerState, events },

    agentRunner: {
      stop: vi.fn((id: string) => {
        const s = runnerState.get(id) ?? { stopped: false, released: false };
        s.stopped = true;
        runnerState.set(id, s);
      }),
      // Teardown releases the runner's in-memory state; it must NOT call the
      // destructive `clear()`, which also deletes the persisted conversation.
      releaseRuntimeState: vi.fn((id: string) => {
        const s = runnerState.get(id) ?? { stopped: false, released: false };
        s.released = true;
        runnerState.set(id, s);
      }),
      clear: vi.fn(() => {
        throw new Error('teardown must not erase persisted history via clear()');
      }),
    } as any,

    terminalManager: {
      getSessionsForAgent: vi.fn((id: string) => {
        const ids = sessions.get(id) ?? new Set();
        return Array.from(ids).map(sid => ({ id: sid, agentId: id }));
      }),
      closeAllForAgent: vi.fn((id: string) => {
        sessions.delete(id);
      }),
    } as any,

    openclawManager: {
      stopAgent: vi.fn(async (id: string) => {
        openclaw.delete(id);
      }),
    } as any,

    mcpClientManager: {
      closeAgent: vi.fn(async (id: string) => {
        mcp.delete(id);
      }),
    } as any,

    eventBus: {
      emit: vi.fn((name: string, ...args: unknown[]) => {
        events.push([name, ...args]);
      }),
    } as any,
  };
}

describe('ChannelTeardownService', () => {
  let stubs: ReturnType<typeof makeStubs>;
  let service: ChannelTeardownService;

  beforeEach(() => {
    stubs = makeStubs();
    service = new ChannelTeardownService({
      agentRunner: stubs.agentRunner,
      terminalManager: stubs.terminalManager,
      openclawManager: stubs.openclawManager,
      mcpClientManager: stubs.mcpClientManager,
      eventBus: stubs.eventBus,
    });
  });

  describe('basic teardown', () => {
    it('leaves no terminal sessions for the channel', async () => {
      stubs.state.sessions.set('ch_a', new Set(['sess_1', 'sess_2']));

      await service.teardown('ch_a', makeChannel({ id: 'ch_a' }));

      expect(stubs.state.sessions.has('ch_a')).toBe(false);
    });

    it('leaves no MCP client connection for the channel', async () => {
      stubs.state.mcp.set('ch_a', true);

      await service.teardown('ch_a', makeChannel({ id: 'ch_a' }));

      expect(stubs.state.mcp.has('ch_a')).toBe(false);
    });

    it('releases agent runner in-memory state without erasing history', async () => {
      stubs.state.runnerState.set('ch_a', { stopped: false, released: false });

      await service.teardown('ch_a', makeChannel({ id: 'ch_a' }));

      expect(stubs.state.runnerState.get('ch_a')).toEqual({ stopped: true, released: true });
      expect(stubs.agentRunner.clear).not.toHaveBeenCalled();
    });

    it('does not affect a different channel', async () => {
      stubs.state.sessions.set('ch_a', new Set(['s1']));
      stubs.state.sessions.set('ch_b', new Set(['s2']));
      stubs.state.mcp.set('ch_a', true);
      stubs.state.mcp.set('ch_b', true);

      await service.teardown('ch_a', makeChannel({ id: 'ch_a' }));

      expect(stubs.state.sessions.has('ch_b')).toBe(true);
      expect(stubs.state.mcp.has('ch_b')).toBe(true);
    });
  });

  describe('runtime-specific cleanup', () => {
    it('stops openclaw subprocess only when runtime is openclaw', async () => {
      stubs.state.openclaw.set('ch_a', true);

      await service.teardown('ch_a', makeChannel({ id: 'ch_a', agentConfig: { runtime: 'openclaw' } }));

      expect(stubs.state.openclaw.has('ch_a')).toBe(false);
      expect(stubs.openclawManager.stopAgent).toHaveBeenCalled();
    });

    it('skips openclaw when runtime is peonbot', async () => {
      stubs.state.openclaw.set('ch_a', true); // would not exist in reality, but proves we don't touch it

      await service.teardown('ch_a', makeChannel({ id: 'ch_a', agentConfig: { runtime: 'peonbot' } }));

      expect(stubs.state.openclaw.has('ch_a')).toBe(true);
      expect(stubs.openclawManager.stopAgent).not.toHaveBeenCalled();
    });

    it('skips openclaw when channel is null (degraded path)', async () => {
      await service.teardown('ch_a', null);

      expect(stubs.openclawManager.stopAgent).not.toHaveBeenCalled();
    });
  });

  describe('resilience', () => {
    it('continues teardown when one step throws', async () => {
      stubs.state.sessions.set('ch_a', new Set(['s1']));
      stubs.state.mcp.set('ch_a', true);

      // Make mcp.close throw — every other step should still run.
      stubs.mcpClientManager.closeAgent = vi.fn(async () => {
        throw new Error('mcp teardown failed');
      });
      service = new ChannelTeardownService({
        agentRunner: stubs.agentRunner,
        terminalManager: stubs.terminalManager,
        openclawManager: stubs.openclawManager,
        mcpClientManager: stubs.mcpClientManager,
        eventBus: stubs.eventBus,
      });

      const report = await service.teardown('ch_a', makeChannel({ id: 'ch_a' }));

      expect(stubs.state.sessions.has('ch_a')).toBe(false);
      expect(stubs.state.runnerState.get('ch_a')?.released).toBe(true);
      expect(report.failures).toBe(1);
      expect(report.steps.find(s => s.name === 'mcp.close')?.ok).toBe(false);
    });

    it('does not throw even when multiple steps fail', async () => {
      stubs.terminalManager.closeAllForAgent = vi.fn(() => { throw new Error('boom1'); });
      stubs.mcpClientManager.closeAgent = vi.fn(async () => { throw new Error('boom2'); });
      service = new ChannelTeardownService({
        agentRunner: stubs.agentRunner,
        terminalManager: stubs.terminalManager,
        openclawManager: stubs.openclawManager,
        mcpClientManager: stubs.mcpClientManager,
        eventBus: stubs.eventBus,
      });

      const report = await service.teardown('ch_a', makeChannel({ id: 'ch_a' }));

      expect(report.failures).toBe(2);
    });
  });

  describe('idempotency', () => {
    it('is safe to call twice', async () => {
      stubs.state.sessions.set('ch_a', new Set(['s1']));

      const r1 = await service.teardown('ch_a', makeChannel({ id: 'ch_a' }));
      const r2 = await service.teardown('ch_a', makeChannel({ id: 'ch_a' }));

      expect(r1.failures).toBe(0);
      expect(r2.failures).toBe(0);
      expect(stubs.state.sessions.has('ch_a')).toBe(false);
    });
  });

  describe('report structure', () => {
    it('records duration and step status for every step', async () => {
      const report = await service.teardown('ch_a', makeChannel({ id: 'ch_a' }));

      expect(report.channelId).toBe('ch_a');
      expect(report.durationMs).toBeGreaterThanOrEqual(0);
      // We expect: agentRunner.stop, terminals.close, mcp.close, agentRunner.releaseRuntimeState (4 steps for peonbot)
      expect(report.steps.length).toBe(4);
      expect(report.steps.every(s => typeof s.durationMs === 'number')).toBe(true);
    });

    it('includes openclaw step when runtime is openclaw', async () => {
      const report = await service.teardown('ch_a', makeChannel({ id: 'ch_a', agentConfig: { runtime: 'openclaw' } }));

      expect(report.steps.length).toBe(5);
      expect(report.steps.some(s => s.name === 'openclaw.stop')).toBe(true);
    });

    it('emits zero failures on a clean run', async () => {
      const report = await service.teardown('ch_a', makeChannel({ id: 'ch_a' }));
      expect(report.failures).toBe(0);
    });
  });
});
