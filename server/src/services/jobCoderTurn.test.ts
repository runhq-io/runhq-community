import { describe, it, expect } from 'vitest';
import { createJobCoderMidTurn } from './jobCoderTurn.js';
import type { CoderChatActivity } from './JobActivityMonitor.js';
import type { TerminalProbedActivity } from './terminalStateProbe.js';

const chat = (over: Partial<CoderChatActivity> = {}): CoderChatActivity => ({
  lastOutputAt: 1, inFlight: false, backgroundAgents: 0, lastToolCallAt: 0, openQuestions: [], recentTurns: [], ...over,
});

const terminal = (activity: 'idle' | 'working' | 'unknown' | null): { activity: TerminalProbedActivity | null; claudeHomeDir: string } => ({
  claudeHomeDir: '/home/coder',
  activity: {
    foreground: { pid: 5, name: 'claude' },
    claudeUnidentified: false,
    codex: null,
    codexUnidentified: false,
    inputReader: null,
    claude: activity === null ? null : {
      pid: 5, procStart: '42', claudeSessionId: 's', name: 'task:x', activity, cwd: '/w', source: 'argv',
    },
  },
});

function midTurn(opts: {
  chat?: CoderChatActivity | null;
  terminals?: Array<{ activity: TerminalProbedActivity | null; claudeHomeDir: string }>;
  openAgents?: (claude: { pid: number }, homeDir: string) => string[];
}) {
  return createJobCoderMidTurn({
    coderChatForJob: () => opts.chat ?? null,
    terminalsForJob: () => opts.terminals ?? [],
    terminalClaudeOpenAgents: opts.openAgents ?? (() => []),
  })('job_1');
}

describe('createJobCoderMidTurn', () => {
  it('a terminal claude the CLI reports busy is mid-turn', () => {
    // The reproduced case: ready-for-review had already marked the job
    // `completed`, while the terminal's claude went on working.
    expect(midTurn({ terminals: [terminal('idle'), terminal('working')] })).toMatch(/terminal/);
  });

  // Regression: the coder launched two background agents and ended its turn
  // a minute later to wait for them — the CLI's registry read `idle` — and a
  // deploy two minutes after that archived the job while those agents were
  // still writing the round's commits.
  it('a terminal claude that is idle but still waiting on background agents is mid-turn', () => {
    const asked: Array<[number, string]> = [];
    const openAgents = (claude: { pid: number }, homeDir: string) => {
      asked.push([claude.pid, homeDir]);
      return ['a0000000000000001', 'a0000000000000002'];
    };

    expect(midTurn({ terminals: [terminal('idle')], openAgents })).toMatch(/2 background agent/);
    expect(asked).toEqual([[5, '/home/coder']]);
  });

  it('an idle terminal claude with no open background agents is at rest', () => {
    expect(midTurn({ terminals: [terminal('idle')], openAgents: () => [] })).toBeNull();
  });

  it('a chat coder with a turn in flight, running subagents, or an open question is mid-turn', () => {
    expect(midTurn({ chat: chat({ inFlight: true }) })).toMatch(/in flight/);
    expect(midTurn({ chat: chat({ backgroundAgents: 2 }) })).toMatch(/subagent/);
    expect(midTurn({ chat: chat({ openQuestions: ['Which env?'] }) })).toMatch(/question/);
  });

  it('is at rest when every coder says so, or none is there to ask', () => {
    expect(midTurn({ chat: chat(), terminals: [terminal('idle')] })).toBeNull();
    expect(midTurn({})).toBeNull();
    // A terminal with no claude, or before its first probe, says nothing.
    expect(midTurn({ terminals: [terminal(null), { activity: null, claudeHomeDir: '/home/coder' }] })).toBeNull();
  });

  it('does not read an UNKNOWN activity as work', () => {
    // No registry status to go on: the old status-only judgement stands.
    expect(midTurn({ terminals: [terminal('unknown')] })).toBeNull();
  });
});
