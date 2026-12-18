/**
 * A job with no agent run: one row in Not started or Archived. The same anatomy
 * as a started job's row (status, name, what is worth knowing on the right), and
 * memoized on the same contract: primitives, a store object, a stable callback.
 */
import React from 'react';
import { ArrowUp, Globe, MessageSquare } from 'lucide-react';
import type { Todo } from '@runhq/server-protocol';
import { useTodoCommentCount } from '@runhq/ui';
import { RUNHQ_FONT_SIZE } from '../../constants';
import { todoStatusMeta } from '../TodoView.constants';

/** Votes and comments, each only when there are any. Nothing says nothing. */
export const JobEngagement: React.FC<{ todoId: string; votes: number }> = ({ todoId, votes }) => {
  const comments = useTodoCommentCount(todoId);
  if (votes <= 0 && comments <= 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums text-slate-400">
      {votes > 0 && (
        <span className="inline-flex items-center gap-0.5" title={`${votes} ${votes === 1 ? 'vote' : 'votes'}`}>
          <ArrowUp className="h-3 w-3" aria-hidden />{votes}
        </span>
      )}
      {comments > 0 && (
        <span className="inline-flex items-center gap-0.5" title={`${comments} ${comments === 1 ? 'comment' : 'comments'}`}>
          <MessageSquare className="h-3 w-3" aria-hidden />{comments}
        </span>
      )}
    </span>
  );
};

const SELECTED_ROW = 'bg-slate-700/80 font-medium text-slate-100 shadow-[inset_2px_0_0_rgb(var(--blue-300))]';
const IDLE_ROW = 'text-slate-300 hover:bg-slate-700/50 hover:text-slate-100';

const TaskRowImpl: React.FC<{
  task: Todo;
  href: string | null;
  selected: boolean;
  onSelect: (todoId: string) => void;
  /** Right-click: the host decides whether it has a menu for this task. */
  onContextMenu?: (e: React.MouseEvent, task: Todo) => void;
}> = ({ task, href, selected, onSelect, onContextMenu }) => {
  const meta = todoStatusMeta(task.status);
  return (
    <li>
      <a
        href={href ?? '#'}
        onClick={(e) => { e.preventDefault(); onSelect(task.id); }}
        onContextMenu={onContextMenu ? (e) => onContextMenu(e, task) : undefined}
        aria-current={selected ? 'true' : undefined}
        className={`mx-1.5 flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors ${selected ? SELECTED_ROW : IDLE_ROW}`}
      >
        <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center [&>svg]:h-3.5 [&>svg]:w-3.5" title={meta.label}>
          {meta.icon}
        </span>
        <span className="flex-1 truncate" style={{ fontSize: RUNHQ_FONT_SIZE }}>{task.title}</span>
        <JobEngagement todoId={task.id} votes={task.upvotes} />
        {task.visibility === 'public' && (
          <span title="Public" className="shrink-0 text-slate-500">
            <Globe className="h-3 w-3" aria-label="Public" />
          </span>
        )}
      </a>
    </li>
  );
};

export const TaskRow = React.memo(TaskRowImpl);
