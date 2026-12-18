/**
 * Which terminal is the job's coder terminal — the one its agent does its
 * work in — and which coder runs there.
 *
 * A job's workflow says so explicitly: its Terminal node launches the coder
 * and names the PTY it runs in (`data.terminalId`, the session LABEL the
 * engine resolves with `getSessionByLabel(jobId, label)`), and the Live Coder
 * node names the coder (`data.kind`). That label is the identity. It is not
 * "the first terminal by creation time": the pre-created `terminal_chat`,
 * a user's extra shells and preview commands all coexist with it.
 *
 * This is the one seam the "view this job's agent conversation" control hangs
 * on. Today only the Claude Code backend is implemented behind it; a Codex
 * coder is reported truthfully as such so the control can say it cannot open
 * that conversation yet, rather than offering a Claude chat over a Codex PTY.
 */

import type { WorkflowNode } from '@runhq/server-protocol';

export type CoderKind = 'claude' | 'codex';

export interface CoderTerminal {
  /** The terminal session label the coder runs in (`terminal_1` by default). */
  label: string;
  kind: CoderKind;
}

const DEFAULT_TERMINAL_LABEL = 'terminal_1';

/** The coder terminal a workflow graph declares, or null when it has no coder. */
export function coderTerminalOf(nodes: readonly WorkflowNode[]): CoderTerminal | null {
  // The Live Coder node is the most explicit statement — it exists to inject
  // into that very PTY — so it wins over a Terminal node's hint.
  for (const node of nodes) {
    if (node.type === 'live-coder') {
      return { label: node.data.terminalId?.trim() || DEFAULT_TERMINAL_LABEL, kind: node.data.kind };
    }
  }
  for (const node of nodes) {
    if (node.type === 'terminal' && node.data.liveCoder) {
      return { label: node.data.terminalId?.trim() || DEFAULT_TERMINAL_LABEL, kind: node.data.liveCoder.kind };
    }
  }
  return null;
}

export interface CoderTerminalDeps {
  workflowSubsystem?: {
    workflowSvc: {
      getJobWorkflow(jobId: string): { definition: { nodes: WorkflowNode[] } } | null;
      getJobWorkflows?(jobIds: readonly string[]): Map<string, { definition: { nodes: WorkflowNode[] } }>;
    };
  } | null;
}

/** The coder terminal of a job, read from its workflow. Null for a job with none, or when the subsystem is absent. */
export function jobCoderTerminal(deps: CoderTerminalDeps, jobId: string): CoderTerminal | null {
  try {
    const workflow = deps.workflowSubsystem?.workflowSvc.getJobWorkflow(jobId);
    return workflow ? coderTerminalOf(workflow.definition.nodes) : null;
  } catch {
    return null;
  }
}

/**
 * The coder terminal of each of `jobIds`, keyed by job id, from one read of
 * their workflows. A job with no workflow, or one whose graph has no coder,
 * is absent — the same answer {@link jobCoderTerminal} gives as null.
 */
export function jobCoderTerminals(deps: CoderTerminalDeps, jobIds: readonly string[]): Map<string, CoderTerminal> {
  const out = new Map<string, CoderTerminal>();
  const svc = deps.workflowSubsystem?.workflowSvc;
  if (!svc || jobIds.length === 0) return out;
  try {
    const workflows = svc.getJobWorkflows
      ? svc.getJobWorkflows(jobIds)
      : new Map(jobIds.flatMap((id) => { const w = svc.getJobWorkflow(id); return w ? [[id, w] as const] : []; }));
    for (const [jobId, workflow] of workflows) {
      const coder = coderTerminalOf(workflow.definition.nodes);
      if (coder) out.set(jobId, coder);
    }
  } catch {
    return out;
  }
  return out;
}
