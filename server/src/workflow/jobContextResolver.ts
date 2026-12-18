/**
 * Concrete JobContextResolver — bridges the workflow engine to the rest of
 * the server (JobService, AgentEntityService, TodoService, project lookup,
 * TaskExecutionContextService).
 *
 * Builds the `$job` ctx that workflow node templates reference as
 * `{{$job.taskId}}`, `{{$job.allTaskDetails}}`, etc. The keys mirror the
 * legacy `commandTemplate.ts` variables so users moving from the legacy
 * "On Job Start, Run Command" to a workflow Terminal node don't have to
 * relearn placeholders.
 */

import type { Todo } from '@runhq/server-protocol';
import { jobClaudeSessionId } from '../services/claudeSessions/jobSession.js';
import type { JobContext, JobContextResolver } from './engine.js';
import type { JobService } from '../services/JobService.js';
import type { AgentEntityService } from '../services/AgentEntityService.js';
import type { TaskExecutionContextService } from '../services/TaskExecutionContextService.js';
import { LIVE_CHAT_INSTRUCTIONS, type LiveChatAudience } from './templates.js';

/**
 * Who reads this ticket's live chat (see LiveChatAudience): its reporter when
 * someone outside the team reported it — the same test the BE applies before it
 * opens a Live session conversation for a coder's post
 * (`ensureLiveConversationForServerTask`) — else only the team.
 */
export function liveChatAudienceOf(todo: Pick<Todo, 'createdByType'>): LiveChatAudience {
  return todo.createdByType === 'external' ? 'customer' : 'team';
}

interface ProjectLookup {
  get(id: string): { startingFolder?: string | null } | null | undefined;
}

/**
 * Makes sure the job's recorded worktree exists on disk, putting it back from
 * the job's branch when it does not (see WorktreeManager.restore). Throws, with
 * the reason, when it cannot.
 */
export type JobWorktreeRestorer = (job: { id: string; projectId?: string | null; gitBranch?: string | null; gitWorktreePath: string }) => Promise<void>;

/**
 * Reads a Todo by id. In production this is `WorkspaceTaskReadService.get`,
 * which fetches the canonical task from the BE cloud API and merges it with
 * local execution state. Tests can pass a stub. Returns null when the todo
 * is not found; throws on transient backend failures (network/5xx) which
 * the resolver swallows so a transient lookup error doesn't kill the run.
 */
export interface TaskReader {
  get(todoId: string): Promise<Todo | null>;
}

export interface JobContextResolverDeps {
  jobService: JobService;
  agentEntityService: AgentEntityService;
  taskReader?: TaskReader;
  taskExecutionContext?: TaskExecutionContextService;
  projectService?: ProjectLookup;
  restoreWorktree?: JobWorktreeRestorer;
}

export function makeJobContextResolver(deps: JobContextResolverDeps): JobContextResolver {
  return {
    async resolve(jobId: string): Promise<JobContext | undefined> {
      const job = deps.jobService.get(jobId);
      if (!job) return undefined;

      const agent = job.agentId ? deps.agentEntityService.get(job.agentId) : null;
      const agentName = agent?.name ?? 'agent';

      const ctx: JobContext = { jobId, agentName, liveChatInstructions: '' };
      // Until the ticket is read, assume the stricter audience for a job that
      // was confined as untrusted; a todoless job is always the team's own.
      let audience: LiveChatAudience = job.untrusted ? 'customer' : 'team';

      // Carry the untrusted (widget-origin) flag so the engine can FAIL CLOSED
      // on Secret Variables for untrusted runs (see JobContext.untrusted).
      if (job.untrusted) ctx.untrusted = true;
      ctx.coderLaunchMode = job.coderLaunchMode;

      // Carry the channel ID so the engine can pass it to executors that
      // need to scope side effects (terminal tabs, file sandbox)
      // to the chat surface, not to the AgentEntity ID.
      if (job.channelId) ctx.channelId = job.channelId;

      // Surface the persisted worktree path so executors that fire OUTSIDE the
      // job-started run — notably the widget-message (live-coder) delivery
      // branch, which starts at its own trigger and never re-runs the Worktree
      // node — can still target the isolated worktree (e.g. `cd <worktree> &&
      // codex exec resume`). The Worktree node also sets this at run time for
      // the job-started path; reading it from the job record makes it available
      // to every trigger's run.
      //
      // The record outlives the directory: a worktree removed by anything other
      // than RunHQ's own removal (which clears the record) leaves the job
      // pointing at nothing, and its coder — which resumes only from the
      // directory its conversation was filed under — cannot start there. Put it
      // back before anything runs in it; when that is impossible, say why, so
      // the launch fails with the reason rather than a process that never
      // started.
      if (job.gitWorktreePath) {
        ctx.gitWorktreePath = job.gitWorktreePath;
        if (deps.restoreWorktree) {
          try {
            await deps.restoreWorktree({ ...job, gitWorktreePath: job.gitWorktreePath });
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            console.warn(`[jobContextResolver] job ${jobId}: worktree ${job.gitWorktreePath} is missing and could not be restored: ${reason}`);
            ctx.gitWorktreeUnavailable = `This job's worktree ${job.gitWorktreePath} no longer exists and could not be restored (${reason})`;
          }
        }
      }

      if (job.projectId && deps.projectService) {
        const project = deps.projectService.get(job.projectId);
        if (project?.startingFolder) ctx.projectPath = project.startingFolder;
      }

      if (job.todoId && deps.taskReader) {
        try {
          const todo = await deps.taskReader.get(job.todoId);
          if (todo) {
            ctx.taskId = todo.id;
            audience = liveChatAudienceOf(todo);
            // Canonical (BE) task id — used by the Worktree node to derive the
            // default `ticket-<8hex>` branch slug the BE pull_request webhook
            // auto-links PRs by. Also templatable as `{{$job.canonicalTaskId}}`.
            if (todo.canonicalTaskId) ctx.canonicalTaskId = todo.canonicalTaskId;
            ctx.taskTitle = todo.title;
            if (todo.description) ctx.taskDescription = todo.description;
            if (deps.taskExecutionContext) {
              try {
                ctx.allTaskDetails = await deps.taskExecutionContext.buildTaskDetailsBlock(todo);
              } catch (err) {
                console.warn(`[jobContextResolver] buildTaskDetailsBlock failed for todo ${todo.id}:`, err);
              }
            }
          }
        } catch (err) {
          // Backend transient failure — fall back to taskId only (it's on
          // the job record). The workflow continues; templates that
          // reference unset $job.taskTitle/etc. resolve to empty strings.
          console.warn(`[jobContextResolver] taskReader.get(${job.todoId}) failed:`, err);
          ctx.taskId = job.todoId;
        }
      } else if (job.todoId) {
        // Even without a reader, surface the raw id.
        ctx.taskId = job.todoId;
      }

      // Todoless jobs (created via QuickTaskModal without "Create as todo
      // task") still need {{$job.allTaskDetails}} to resolve, otherwise the
      // default agent template fails with UnresolvedReferenceError on first
      // run. The user's task description is persisted as job.objective at
      // creation; use it as the all-task-details / title source so the
      // workflow has a meaningful seed.
      if (!ctx.allTaskDetails && job.objective) {
        ctx.allTaskDetails = job.objective;
        if (!ctx.taskTitle) ctx.taskTitle = job.objective;
      }

      // NOTE: `allTaskDetails` is the task content, nothing more. The
      // autonomous finish-up instructions (commit → push → ready-for-review)
      // are template content — visible text in the autonomous templates'
      // Terminal command (see AUTONOMOUS_FINISH_INSTRUCTIONS in templates.ts)
      // — not something this resolver injects behind the graph's back.

      // {{$job.taskId}} is the canonical per-run identifier (the templating
      // docstring uses it as the example for `--name task:{{$job.taskId}}`).
      // For todoless jobs there is no todo id, so fall back to the job id —
      // always unique, always present — instead of leaving the reference
      // unresolved and throwing at command-build time.
      if (!ctx.taskId) ctx.taskId = job.id;
      ctx.liveChatInstructions = LIVE_CHAT_INSTRUCTIONS[audience];
      // The session id the job's Claude coder is launched under
      // (`--session-id {{$job.claudeSessionId}}`): derived from the task id,
      // so the chat surface can find the conversation without asking the
      // process. See services/claudeSessions/jobSession.ts.
      ctx.claudeSessionId = jobClaudeSessionId(ctx.taskId);

      return ctx;
    },
  };
}
