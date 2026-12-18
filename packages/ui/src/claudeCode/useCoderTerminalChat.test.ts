import { describe, expect, it } from 'vitest';
import { claudeAttachmentsByTerminal, describeCoderSwitchFailure } from './useCoderTerminalChat';

describe('claudeAttachmentsByTerminal', () => {
  it('binds each chat instance to the terminal it was opened for', () => {
    const byTerminal = claudeAttachmentsByTerminal([
      { instanceId: 't-1', modalityType: 'terminal', state: {} },
      { instanceId: 'cc-1', modalityType: 'claude-code', state: { terminalId: 't-1', claudeSessionId: 's-1', kind: 'mirror' } },
      { instanceId: 'cc-2', modalityType: 'claude-code', state: { terminalId: 't-2', claudeSessionId: '', kind: 'process', coder: 'codex' } },
      // A project chat bound to no pane is nobody's attachment.
      { instanceId: 'cc-3', modalityType: 'claude-code', state: { claudeSessionId: 's-3' } },
    ]);
    expect([...byTerminal.keys()]).toEqual(['t-1', 't-2']);
    expect(byTerminal.get('t-1')).toEqual({ instanceId: 'cc-1', claudeSessionId: 's-1', kind: 'mirror', coder: 'claude' });
    // '' is a Codex session that has not been named a thread yet.
    expect(byTerminal.get('t-2')).toEqual({ instanceId: 'cc-2', claudeSessionId: null, kind: 'process', coder: 'codex' });
  });
});

describe('describeCoderSwitchFailure', () => {
  it("names the refusal in the job's coder's words, and falls back to the server's message", () => {
    expect(describeCoderSwitchFailure({ code: 'NO_CLAUDE_IN_TERMINAL' }, 'codex', 'x')).toBe('Codex is no longer running in this terminal.');
    expect(describeCoderSwitchFailure({ code: 'CLAUDE_SESSION_BUSY' }, 'claude', 'x')).toMatch(/already open/);
    expect(describeCoderSwitchFailure({ error: 'Nope' }, 'claude', 'fallback')).toBe('Nope');
    expect(describeCoderSwitchFailure(undefined, undefined, 'fallback')).toBe('fallback');
  });
});
