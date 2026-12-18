/**
 * Work the CLI is doing off to the side — a command it backgrounded, a
 * subagent — listed under the conversation the way the terminal lists it
 * under its input: what, what it is doing right now, and for how long.
 * One clock for the whole strip, ticking only while there is something to time.
 * A busy turn can run a score of these at once, so the strip shows at most
 * BACKGROUND_WORK_VISIBLE_ROWS and scrolls the rest rather than pushing the
 * conversation off the pane.
 *
 * A command's row opens its output (ClaudeTaskOutputPanel), an agent's row
 * its work (ClaudeAgentPanel); every row can be stopped. A server that
 * predates those frames (features.backgroundTaskControl, .agentTranscript)
 * leaves its rows closed: the strip is a plain list there.
 */
import React, { useEffect, useState } from 'react';
import { Bot, Loader2, ShieldQuestion, Square, TerminalSquare } from 'lucide-react';
import { formatClaudeElapsed, type ClaudeBackgroundTask } from '@runhq/ui';

const BACKGROUND_WORK_VISIBLE_ROWS = 5;
const BACKGROUND_WORK_ROW_PX = 20; // h-5
const BACKGROUND_WORK_GAP_PX = 2; // space-y-0.5
const BACKGROUND_WORK_MAX_HEIGHT_PX =
  BACKGROUND_WORK_VISIBLE_ROWS * BACKGROUND_WORK_ROW_PX + (BACKGROUND_WORK_VISIBLE_ROWS - 1) * BACKGROUND_WORK_GAP_PX;

export interface ClaudeBackgroundWorkProps {
  instanceId: string;
  tasks: ClaudeBackgroundTask[];
  /** Open a row: a command's output, an agent's work. */
  onOpen?: (task: ClaudeBackgroundTask) => void;
  /** The kinds of row the server can open (none when it serves neither). */
  openKinds?: ReadonlyArray<ClaudeBackgroundTask['kind']>;
  /** This surface may stop tasks (it owns the process). */
  canStop: boolean;
  /** Tasks blocked until the person answers what they asked (waitingBackgroundTasks). */
  waiting?: ReadonlySet<string>;
  className?: string;
}

export const ClaudeBackgroundWork: React.FC<ClaudeBackgroundWorkProps> = ({ instanceId, tasks, onOpen, openKinds = [], canStop, waiting, className }) => {
  const [now, setNow] = useState(() => Date.now());
  const [stopping, setStopping] = useState<Record<string, true>>({});
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const stop = async (task: ClaudeBackgroundTask) => {
    setStopping((s) => ({ ...s, [task.id]: true }));
    setError(null);
    const result = await window.server?.claudeCode?.stopTask(instanceId, task.id);
    // Success shows as the row leaving the list (the CLI's next task list).
    if (!result?.success) {
      setError(result?.error || 'Could not stop it.');
      setStopping(({ [task.id]: _gone, ...rest }) => rest);
    }
  };

  return (
    <div className={className}>
      <div
        className="space-y-0.5 overflow-y-auto overscroll-contain text-[11px] leading-4 text-slate-400"
        style={{ maxHeight: BACKGROUND_WORK_MAX_HEIGHT_PX }}
        aria-label="Background work"
      >
        {tasks.map((task) => {
          const opens = !!onOpen && openKinds.includes(task.kind);
          // Blocked on the person: what it last did is not what it is doing.
          const blocked = waiting?.has(task.id) === true;
          const body = (
            <>
              {blocked
                ? <ShieldQuestion className="w-3 h-3 shrink-0 text-amber-300" />
                : task.kind === 'agent'
                  ? <Bot className="w-3 h-3 shrink-0 text-violet-400" />
                  : <TerminalSquare className="w-3 h-3 shrink-0 text-slate-500" />}
              <span className="truncate text-slate-300">{task.description}</span>
              {blocked
                ? <span className="shrink-0 text-amber-300" data-testid="background-task-waiting">Waiting for you</span>
                : task.activity && <span className="truncate text-slate-500">{task.activity}</span>}
              {task.startedAt !== null && (
                <span className="ml-auto shrink-0 tabular-nums text-slate-500">{formatClaudeElapsed(now - task.startedAt)}</span>
              )}
            </>
          );
          return (
            <div key={task.id} className="group/task flex h-5 items-center gap-1 min-w-0">
              {opens ? (
                <button
                  type="button"
                  onClick={() => onOpen?.(task)}
                  title={task.kind === 'agent' ? 'Show its work' : 'Show output'}
                  className="flex h-5 min-w-0 flex-1 items-center gap-2 rounded px-1 -mx-1 text-left hover:bg-slate-800/70"
                >
                  {body}
                </button>
              ) : (
                <div className="flex h-5 min-w-0 flex-1 items-center gap-2">{body}</div>
              )}
              {canStop && (
                <button
                  type="button"
                  onClick={() => void stop(task)}
                  disabled={!!stopping[task.id]}
                  aria-label={`Stop ${task.description || 'task'}`}
                  title="Stop"
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-slate-500 opacity-0 transition-opacity hover:bg-slate-800 hover:text-rose-300 focus-visible:opacity-100 group-hover/task:opacity-100 [@media(hover:none)]:opacity-100 disabled:opacity-100"
                >
                  {stopping[task.id] ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-2.5 w-2.5" />}
                </button>
              )}
            </div>
          );
        })}
      </div>
      {error && <p className="mt-0.5 text-[11px] text-rose-300" role="alert">{error}</p>}
    </div>
  );
};
