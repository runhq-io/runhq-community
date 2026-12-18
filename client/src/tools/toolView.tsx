/**
 * A tool's view (tools/toolViews.tsx) and everything the host hands it —
 * apart from the table, so that the cloud's tools (tools/cloudTools.tsx) bind
 * theirs against the same contract.
 */
import type { Channel, Job, Project } from '@runhq/server-protocol';
import { ToolEmptyState } from './panes/ToolEmptyState';

/**
 * Everything a tool's view may need, resolved once by the host.
 *
 * Deliberately a closed shape rather than "pass whatever": a tool that needs
 * something new declares it here, where every other tool can see the cost of
 * resolving it on every pane.
 */
export interface ToolViewContext {
  projectId: string;
  /** Reactive — the views re-render as the project hydrates or changes. */
  project: Project | undefined;
  isAdmin: boolean;
  /** Open a job: selects it AND switches the pane to the Jobs tool. */
  onSelectJob: (jobId: string) => void;
  /** Open a task in the Jobs tool: its job when it has one, else the task beside the list. */
  onOpenTask: (todoId: string) => void;
  /** The selected job, already checked to belong to THIS project. */
  selectedJob: Job | null;
  /** Every todo channel of the project (Todo and the CRM's Tickets list them). */
  todoChannels: Channel[];
  /** The project's files channel, when it has one. */
  filesChannel: Channel | undefined;
  /** The Todo tool's channel selection — held by the host so it survives tool switches. */
  todoSelection: string | 'all';
  setTodoSelection: (id: string | 'all') => void;
}

/** One tool's body. */
export type ToolView = (ctx: ToolViewContext) => React.ReactNode;

/**
 * Most tools are nothing without their project. One helper rather than the
 * same ternary fifteen times — and one place to change what that state says.
 */
export function withProject(ctx: ToolViewContext, render: (project: Project) => React.ReactNode): React.ReactNode {
  return ctx.project ? render(ctx.project) : <ToolEmptyState message="Project not found" />;
}

