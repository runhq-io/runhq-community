import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ActivityMonitor, type ExecutionTracker, type ActivityMonitorDeps } from './ActivityMonitor.js';

function createMockDeps(overrides: Partial<ActivityMonitorDeps> = {}): ActivityMonitorDeps {
  return {
    agentService: { get: vi.fn() } as any,
    channelService: {} as any,
    terminalManager: {} as any,
    executionTracker: { isRunning: vi.fn().mockReturnValue(false) } as ExecutionTracker,
    onStatusChange: vi.fn(),
    ...overrides,
  };
}

describe('ActivityMonitor', () => {
  describe('onDelegated', () => {
    it('should transition agent from working to idle when stop_chat delegates to subprocess', () => {
      const deps = createMockDeps();
      const monitor = new ActivityMonitor(deps);

      // Simulate: agent starts executing → becomes 'working'
      monitor.onExecutionStarted('agent-1');

      // Verify it transitioned to working
      expect(deps.onStatusChange).toHaveBeenCalledWith('agent-1', 'working', null);
      (deps.onStatusChange as any).mockClear();

      // Now stop_chat is called → agent delegates to subprocess
      monitor.onDelegated('agent-1');

      // Should transition to idle
      expect(deps.onStatusChange).toHaveBeenCalledWith('agent-1', 'idle', null);
    });

    it('should allow terminal activity to re-trigger working status after delegation', () => {
      const deps = createMockDeps();
      const monitor = new ActivityMonitor(deps);

      // Agent starts, becomes working
      monitor.onExecutionStarted('agent-1');
      (deps.onStatusChange as any).mockClear();

      // stop_chat delegates
      monitor.onDelegated('agent-1');
      expect(deps.onStatusChange).toHaveBeenCalledWith('agent-1', 'idle', null);
      (deps.onStatusChange as any).mockClear();

      // Now terminal activity happens from delegated subprocess
      // This should be able to re-trigger working (unlike onTurnEnded which blocks it)
      monitor.onExecutionStarted('agent-1');
      expect(deps.onStatusChange).toHaveBeenCalledWith('agent-1', 'working', null);
    });

    it('should NOT leave stop button showing after stop_chat (the original bug)', () => {
      const deps = createMockDeps();
      const monitor = new ActivityMonitor(deps);

      // Agent starts working
      monitor.onExecutionStarted('agent-1');
      expect(deps.onStatusChange).toHaveBeenLastCalledWith('agent-1', 'working', null);

      // Agent calls stop_chat → delegates to terminal subprocess
      // Previously this did NOT transition to idle, leaving the UI showing 'running'
      monitor.onDelegated('agent-1');

      // After delegation, status should be idle (not working)
      // The client maps idle → no stop button, no "will be queued" placeholder
      expect(deps.onStatusChange).toHaveBeenLastCalledWith('agent-1', 'idle', null);
    });
  });

  describe('onCompleted', () => {
    it('should transition agent from working to completed when task_complete finishes', () => {
      const deps = createMockDeps();
      const monitor = new ActivityMonitor(deps);

      monitor.onExecutionStarted('agent-1');
      (deps.onStatusChange as any).mockClear();

      monitor.onCompleted('agent-1', 'Done');

      expect(deps.onStatusChange).toHaveBeenCalledWith('agent-1', 'completed', 'Done');
      expect(monitor.getStatus('agent-1')).toEqual({ status: 'completed', summary: 'Done' });
    });
  });
});
