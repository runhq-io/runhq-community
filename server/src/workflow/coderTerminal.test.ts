import { describe, it, expect, vi } from 'vitest';
import type { WorkflowNode } from '@runhq/server-protocol';
import { coderTerminalOf, jobCoderTerminal, jobCoderTerminals } from './coderTerminal.js';

const pos = { x: 0, y: 0 };
const terminal = (data: Record<string, unknown>): WorkflowNode =>
  ({ id: 't', type: 'terminal', position: pos, data: { command: 'x', ...data } } as unknown as WorkflowNode);
const liveCoder = (data: Record<string, unknown>): WorkflowNode =>
  ({ id: 'lc', type: 'live-coder', position: pos, data } as unknown as WorkflowNode);
const trigger: WorkflowNode = { id: 'tr', type: 'trigger', position: pos, data: { kind: 'job_started' } } as unknown as WorkflowNode;

describe('coderTerminalOf', () => {
  it('reads the live-coder node: its terminal label and coder kind', () => {
    expect(coderTerminalOf([trigger, terminal({ terminalId: 'terminal_1', liveCoder: { kind: 'claude' } }), liveCoder({ kind: 'claude', terminalId: 'terminal_1' })]))
      .toEqual({ label: 'terminal_1', kind: 'claude' });
  });

  it('reports a codex coder as codex — never as a claude chat over a codex PTY', () => {
    expect(coderTerminalOf([liveCoder({ kind: 'codex', terminalId: 'terminal_1' })])).toEqual({ label: 'terminal_1', kind: 'codex' });
  });

  it('falls back to a terminal node that launches a coder, defaulting the label the engine defaults', () => {
    expect(coderTerminalOf([terminal({ liveCoder: { kind: 'claude' } })])).toEqual({ label: 'terminal_1', kind: 'claude' });
    expect(coderTerminalOf([terminal({ terminalId: 'work', liveCoder: { kind: 'codex' } })])).toEqual({ label: 'work', kind: 'codex' });
  });

  it('is null for a graph with no coder at all', () => {
    expect(coderTerminalOf([trigger, terminal({ command: 'npm test' })])).toBeNull();
    expect(coderTerminalOf([])).toBeNull();
  });
});

describe('jobCoderTerminal', () => {
  it('reads the job workflow, and is null without a subsystem or a workflow', () => {
    const deps = { workflowSubsystem: { workflowSvc: { getJobWorkflow: (id: string) => (id === 'job-1' ? { definition: { nodes: [liveCoder({ kind: 'claude', terminalId: 'terminal_1' })] } } : null) } } };
    expect(jobCoderTerminal(deps, 'job-1')).toEqual({ label: 'terminal_1', kind: 'claude' });
    expect(jobCoderTerminal(deps, 'job-2')).toBeNull();
    expect(jobCoderTerminal({}, 'job-1')).toBeNull();
  });
});

describe('jobCoderTerminals', () => {
  const graphs: Record<string, { definition: { nodes: ReturnType<typeof liveCoder>[] } }> = {
    'job-1': { definition: { nodes: [liveCoder({ kind: 'claude', terminalId: 'terminal_1' })] } },
    'job-2': { definition: { nodes: [] } },
    'job-3': { definition: { nodes: [liveCoder({ kind: 'codex', terminalId: 'work' })] } },
  };

  it('answers for every job from one batched read, leaving out jobs with no workflow or no coder', () => {
    const getJobWorkflows = vi.fn((ids: readonly string[]) => new Map(ids.flatMap((id) => (graphs[id] ? [[id, graphs[id]] as const] : []))));
    const deps = { workflowSubsystem: { workflowSvc: { getJobWorkflow: () => null, getJobWorkflows } } };
    const out = jobCoderTerminals(deps, ['job-1', 'job-2', 'job-3', 'job-none']);
    expect([...out]).toEqual([['job-1', { label: 'terminal_1', kind: 'claude' }], ['job-3', { label: 'work', kind: 'codex' }]]);
    expect(getJobWorkflows).toHaveBeenCalledTimes(1);
  });

  it('falls back to per-job reads for a service without the batched read, and is empty without a subsystem', () => {
    const deps = { workflowSubsystem: { workflowSvc: { getJobWorkflow: (id: string) => graphs[id] ?? null } } };
    expect([...jobCoderTerminals(deps, ['job-1', 'job-2'])]).toEqual([['job-1', { label: 'terminal_1', kind: 'claude' }]]);
    expect(jobCoderTerminals({}, ['job-1']).size).toBe(0);
  });
});
