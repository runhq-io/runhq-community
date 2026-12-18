import { describe, it, expect } from 'vitest';
import { buildRuntimeOperatorAgent, RUNTIME_OPERATOR_PROMPT, RUNTIME_OPERATOR_AGENT_ID } from './runtimeOperatorAgent.js';

const editing = { id: 'ae_1', serverId: 'srv_1', name: 'claude coder' } as any;

describe('buildRuntimeOperatorAgent', () => {
  it('returns an AgentLike carrying the runtime operator prompt', () => {
    const a = buildRuntimeOperatorAgent(editing);
    expect(a.id).toBe(RUNTIME_OPERATOR_AGENT_ID);
    expect(a.serverId).toBe('srv_1');
    expect(a.systemPrompt).toBe(RUNTIME_OPERATOR_PROMPT);
    expect(a.rawSystemPrompt).toBe(false);
    expect(a.config?.model).toBe('claude-sonnet-4-6');
  });

  it('prompt instructs run_workflow for resume/run and conservative self-correct', () => {
    expect(RUNTIME_OPERATOR_PROMPT).toMatch(/run_workflow/);
    expect(RUNTIME_OPERATOR_PROMPT.toLowerCase()).toMatch(/resume/);
    expect(RUNTIME_OPERATOR_PROMPT).toMatch(/modify_workflow/);
    expect(RUNTIME_OPERATOR_PROMPT.toLowerCase()).toMatch(/display limit/);     // non-defect: truncated display
    expect(RUNTIME_OPERATOR_PROMPT.toLowerCase()).toMatch(/valid pipeline end/); // non-defect: leaf terminal node
  });
});

describe('RUNTIME_OPERATOR_PROMPT', () => {
  it('instructs to resume the Claude session for feedback rather than re-run the graph', () => {
    expect(RUNTIME_OPERATOR_PROMPT).toMatch(/claude --resume/);
    expect(RUNTIME_OPERATOR_PROMPT).toMatch(/terminal_run/);
    expect(RUNTIME_OPERATOR_PROMPT.toLowerCase()).toMatch(/feedback/);
    expect(RUNTIME_OPERATOR_PROMPT.toLowerCase()).toMatch(/do not.*run_workflow|not.*re-?run the graph/);
  });

  it('covers the still-running branch: no second resume, monitor, interrupt if hung', () => {
    expect(RUNTIME_OPERATOR_PROMPT.toLowerCase()).toMatch(/still running/);
    expect(RUNTIME_OPERATOR_PROMPT.toLowerCase()).toMatch(/terminal_interrupt/);
    // must NOT start a second claude --resume while the first is active
    expect(RUNTIME_OPERATOR_PROMPT).toMatch(/do NOT start a second/);
    // must tell the operator to wait/monitor before delivering feedback
    expect(RUNTIME_OPERATOR_PROMPT.toLowerCase()).toMatch(/monitor|watch.*progress|goes idle/);
  });
});
