import type { Context } from 'hono';
import { verifyJobReadyToken } from '../../services/jobReadyToken.js';

// ---------------------------------------------------------------------------
// The gate of the job-terminal routes that act on a job's PROJECT in RunHQ
// cloud — `runhq evolve` (jobEvolve.ts) and `runhq analytics`
// (jobAnalytics.ts). Authed by the job's own ready token (X-RunHQ-Job-Token)
// and nothing else: these routes hand out a project's record and its data
// sources' credentials, which only ever go to a job of that project. The
// project is always the JOB's — a job cannot name another one.
// ---------------------------------------------------------------------------

export interface ProjectJobRec {
  id: string;
  projectId?: string | null;
  /** Started from text nobody on the team wrote (a widget or Errors-tab ticket): never handed secrets or the record. */
  untrusted?: boolean;
  /** The task the job works on, when it has one. */
  todoId?: string | null;
}

export type JobRouteErrorStatus = 400 | 403 | 404 | 409 | 422 | 502 | 503 | 504;

/** A refusal the route answers with `{ ok: false, error }` at `status`. */
export class JobRouteError extends Error {
  constructor(message: string, readonly status: JobRouteErrorStatus) {
    super(message);
  }
}

/**
 * The job behind the token and its project — or a JobRouteError. `what`
 * names the commands in the refusals ("Evolve commands").
 */
export function authorizeProjectJob(
  c: Context,
  deps: { jobReadyTokenSecret: string | null; jobService: { get(id: string): ProjectJobRec | null | undefined } },
  what: string,
): { job: ProjectJobRec; projectId: string } {
  const job = deps.jobService.get(c.req.param('id') ?? '');
  if (!job) throw new JobRouteError('Job not found', 404);
  if (!verifyJobReadyToken(job.id, c.req.header('X-RunHQ-Job-Token'), deps.jobReadyTokenSecret)) {
    throw new JobRouteError(`Forbidden: ${what} only work from the job terminal they were started in`, 403);
  }
  // An untrusted job runs on text an outsider wrote. It gets no project
  // secrets anywhere else (workflow engine, kickoff), and these are no exception.
  if (job.untrusted) throw new JobRouteError(`${what} are not available to jobs started from untrusted sources`, 403);
  if (!job.projectId) throw new JobRouteError(`this job does not belong to a project, so ${what} have nothing to work on`, 400);
  return { job, projectId: job.projectId };
}

export async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new JobRouteError('the request body must be JSON', 400);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new JobRouteError('the request body must be a JSON object', 400);
  return body as Record<string, unknown>;
}
