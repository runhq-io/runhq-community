/**
 * The Jobs tool's master-detail body: the job list and the selected job.
 *
 * Wide viewports show both, the list as a fixed column beside the job. A
 * narrow viewport (the same breakpoint that moves the channel pane into the
 * drawer) shows ONE at a time, Discord-style: the list owns the width until a
 * job is picked, then the job owns it and its header carries the way back.
 * The list is kept mounted-but-hidden behind the job — the same idiom the
 * keep-alive host uses for panes — so a round trip never re-renders every row
 * or refetches; and the "Select a job" placeholder never appears on a phone,
 * where the list itself is the whole screen.
 *
 * And on a phone the open job takes the shell's top bar too: the job's own
 * header already says where you are and carries the way back, so the bar's two
 * rows above it are chrome spent on nothing (see shell/shellChrome). `<` closes
 * the job, which releases the claim, and the bar is back over the list.
 */
import { useCallback, useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { Job } from '@runhq/server-protocol';
import { useConnectionStore, useJobStore } from '@runhq/ui';
import { useIsMobile } from '@/hooks/useIsMobile';
import { JobView } from '../../components/JobView';
import { JobsSidebar } from '../../components/navbar/JobsSidebar';
import { ToolEmptyState } from './ToolEmptyState';
import { usePaneVisible } from '../../components/navbar/paneVisibility';
import { useHideShellChrome } from '../../components/shell/shellChrome';
import { useTaskDetail } from '../../components/TaskDetail';
import { useTodoStore } from '../../stores/todoStore';
import { buildTabPath, parseTabPath } from '../../pages/serverPath';
import { todoViewQuery } from '../../stores/todoTabMemory';

/** A job with no agent run, in the main pane. Its agent starting moves it into the job view. */
const NotStartedPane: React.FC<{
  todoId: string;
  isAdmin: boolean;
  onClose: () => void;
  onSelectTask: (todoId: string) => void;
  onSelectJob: (jobId: string) => void;
}> = ({ todoId, isAdmin, onClose, onSelectTask, onSelectJob }) => {
  const { panel, overlays } = useTaskDetail({ todoId, isAdmin, onClose, onSelectTodo: onSelectTask });
  const liveJobId = useTodoStore((s) => {
    const jobId = s.todos.get(todoId)?.jobId;
    return jobId ?? null;
  });
  const jobIsLive = useJobStore((s) => {
    const job = liveJobId ? s.jobs.get(liveJobId) : undefined;
    return !!job && job.archivedAt == null;
  });
  // Only on the change: a link can open the details of a job that is already
  // running, and that view is what the link asked for.
  const wasLive = useRef(jobIsLive);
  useEffect(() => {
    if (jobIsLive && !wasLive.current && liveJobId) onSelectJob(liveJobId);
    wasLive.current = jobIsLive;
  }, [jobIsLive, liveJobId, onSelectJob]);
  return <>{panel}{overlays}</>;
};

export const JobsToolPane: React.FC<{
  projectId: string;
  /** The selected job, already checked to belong to this project. */
  job: Job | null;
  isAdmin: boolean;
  onSelectJob: (jobId: string) => void;
}> = ({ projectId, job, isAdmin, onSelectJob }) => {
  const isMobile = useIsMobile();
  const deselect = () => useJobStore.getState().selectJob(null);
  const jobOpen = job !== null;

  // Which not-started job is open lives in the URL (`?todo=`), like the job id,
  // so it survives a reload and can be linked to. This pane stays mounted behind
  // other tools, so the param only speaks while the URL is this pane's own; until
  // then the pane keeps what it last showed.
  const serverId = useConnectionStore((s) => s.serverId);
  const navigate = useNavigate();
  const location = useLocation();
  const heldTask = useRef<string | null>(null);
  if (serverId) {
    const parsed = parseTabPath(serverId, location.pathname);
    if (parsed.projectId === projectId && parsed.selection?.kind === 'tab' && parsed.selection.tab === 'jobs') {
      heldTask.current = new URLSearchParams(location.search).get('todo');
    }
  }
  const taskId = jobOpen ? null : heldTask.current;
  const openTask = useCallback((todoId: string) => {
    if (!serverId) return;
    // The URL first: the job selection clearing must find the path already right.
    navigate(buildTabPath(serverId, projectId, 'jobs') + todoViewQuery(todoId));
    useJobStore.getState().selectJob(null);
  }, [navigate, serverId, projectId]);
  const closeTask = useCallback(() => {
    if (serverId) navigate(buildTabPath(serverId, projectId, 'jobs'));
  }, [navigate, serverId, projectId]);

  // On mobile the open job covers the list; otherwise the list is a column.
  const listHidden = isMobile && (jobOpen || taskId !== null);
  const paneVisible = usePaneVisible();
  // Only while this pane is the one on screen: it stays mounted behind other
  // tools, and a hidden job must not keep the bar away from them.
  useHideShellChrome(listHidden && paneVisible);

  return (
    <div className="h-full flex">
      <div
        className={
          isMobile
            ? 'flex-1 min-w-0 overflow-y-auto'
            : 'w-64 shrink-0 border-r border-slate-700/70 overflow-y-auto'
        }
        style={listHidden ? { display: 'none' } : undefined}
        data-testid="jobs-list"
      >
        <JobsSidebar projectId={projectId} onSelectJob={onSelectJob} selectedTaskId={taskId} onSelectTask={openTask} />
      </div>
      {jobOpen ? (
        <div className="flex-1 min-w-0">
          <JobView
            job={job}
            isAdmin={isAdmin}
            onClose={deselect}
            // Only when the list is off screen does the job need a way back.
            onBack={isMobile ? deselect : undefined}
          />
        </div>
      ) : taskId !== null ? (
        <div className="flex-1 min-w-0">
          <NotStartedPane
            key={taskId}
            todoId={taskId}
            isAdmin={isAdmin}
            onClose={closeTask}
            onSelectTask={openTask}
            onSelectJob={onSelectJob}
          />
        </div>
      ) : !isMobile ? (
        <div className="flex-1 min-w-0">
          <ToolEmptyState message="Select a job" />
        </div>
      ) : null}
    </div>
  );
};
