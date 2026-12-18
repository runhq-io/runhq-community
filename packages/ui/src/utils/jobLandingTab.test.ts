import { describe, it, expect } from 'vitest';
import { pickJobLandingTab, type LandingInstance } from './jobLandingTab';

function term(id: string, lastActivityAt: number, label = id): LandingInstance {
  return { instanceId: id, modalityType: 'terminal', label, lastActivityAt };
}

describe('pickJobLandingTab', () => {
  it('returns null when there are no instances (job lands on Graph)', () => {
    expect(pickJobLandingTab([])).toBeNull();
  });

  it('lands on terminal_chat — it is the agent working terminal (live PTY/shell), not blank', () => {
    // For chat/agentic jobs the agent runs inside `terminal_chat`; it spawns a
    // PTY immediately so it always shows a shell + agent output, never blank.
    const instances = [term('terminal-1', 100, 'terminal_chat')];
    expect(pickJobLandingTab(instances)).toBe('terminal-1');
  });

  it('selects the most-recently-active terminal (terminal_chat counts equally)', () => {
    const instances = [term('terminal-1', 100, 'terminal_chat'), term('terminal-2', 50, 'terminal_1')];
    expect(pickJobLandingTab(instances)).toBe('terminal-1');
  });

  it('selects the most-recently-active terminal among several', () => {
    const instances = [
      term('terminal-2', 50, 'terminal_1'),
      term('terminal-3', 900, 'terminal_2'),
      term('terminal-4', 300, 'terminal_3'),
    ];
    expect(pickJobLandingTab(instances)).toBe('terminal-3');
  });

  it('selects terminal_chat when it is the most recently active terminal', () => {
    const instances = [
      term('terminal-1', 9999, 'terminal_chat'),
      term('terminal-2', 100, 'terminal_1'),
    ];
    expect(pickJobLandingTab(instances)).toBe('terminal-1');
  });

  it('ignores files instances', () => {
    const instances: LandingInstance[] = [
      { instanceId: 'files-1', modalityType: 'files', label: 'Files', lastActivityAt: 999 },
    ];
    expect(pickJobLandingTab(instances)).toBeNull();
  });
});
