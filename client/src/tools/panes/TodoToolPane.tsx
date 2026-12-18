/**
 * The Tickets tool's body: the list, and the open ticket beside it.
 *
 * The channel selection is the HOST's (`TabContent`), not this component's,
 * so it survives switching to another tool and back within a project. It is
 * chosen inside the list now — a filter, a chip and a grouping — rather than
 * a column of its own: most projects have one todo channel, and the column
 * took a fifth of the width to say so.
 */
import type { Channel } from '@runhq/server-protocol';
import { TodoView } from '../../components/TodoView';
import { ToolEmptyState } from './ToolEmptyState';

export const TodoToolPane: React.FC<{
  projectId: string;
  todoChannels: Channel[];
  selection: string | 'all';
  onSelect: (id: string | 'all') => void;
  isAdmin: boolean;
  onSelectJob: (jobId: string) => void;
}> = ({ projectId, todoChannels, selection, onSelect, isAdmin, onSelectJob }) => (
  <div className="text-roomy h-full bg-slate-900">
    {todoChannels.length > 0 ? (
      <TodoView
        channels={todoChannels}
        activeChannelId={selection}
        projectId={projectId}
        isAdmin={isAdmin}
        onSelectChannel={onSelect}
        onSelectJob={onSelectJob}
      />
    ) : (
      <ToolEmptyState message="No ticket list for this project" />
    )}
  </div>
);
