import type { Context, Hono } from 'hono';
import type { Job } from '@runhq/server-protocol';
import { verifyJobReadyToken } from '../../services/jobReadyToken.js';
import { DeployAuditReportError, type DeployService } from '../../services/DeployService.js';

// ---------------------------------------------------------------------------
// `runhq audit report <file>` — a deploy audit's JOB answers (DeployAuditJobs).
//
//   POST /jobs/:id/audit/report   the answer (DEPLOY_AUDIT_RESULT_SCHEMA)
//
// Authed by the job's own ready token (X-RunHQ-Job-Token) and nothing else:
// only the audit's own job speaks for it, and only about itself — the runs it
// answers are the ones that recorded its job id (DeployService.receiveAuditJobReport).
// The verdict is never the job's: its findings and coverage go in, RunHQ
// decides passed / blocked / incomplete from the audit's own block level.
//
// Answers: `{ ok: true, data }` or `{ ok: false, error }`, which the CLI prints.
// Routes are relative (`/jobs/...`); createJobRoutes mounts them under `/api`.
// ---------------------------------------------------------------------------

export interface JobAuditRouteDeps {
  /** Null: no secret on this server, so no job token verifies (services/jobReadyToken.ts). */
  jobReadyTokenSecret: string | null;
  jobService: { get(id: string): Pick<Job, 'id' | 'projectId'> | null | undefined };
  deployService: Pick<DeployService, 'receiveAuditJobReport'>;
}

function jobOf(c: Context, deps: JobAuditRouteDeps): Pick<Job, 'id' | 'projectId'> | Response {
  const job = deps.jobService.get(c.req.param('id') ?? '');
  if (!job) return c.json({ ok: false, error: 'Job not found' }, 404);
  if (!verifyJobReadyToken(job.id, c.req.header('X-RunHQ-Job-Token'), deps.jobReadyTokenSecret)) {
    return c.json({ ok: false, error: 'Forbidden: `runhq audit` only works from the job terminal of the audit job' }, 403);
  }
  return job;
}

export function registerJobAuditRoutes(app: Hono<any>, deps: JobAuditRouteDeps): void {
  app.post('/jobs/:id/audit/report', async (c) => {
    const job = jobOf(c, deps);
    if (job instanceof Response) return job;
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: 'The report is not valid JSON. Correct it and send it again.' }, 400);
    }
    try {
      return c.json({ ok: true, data: deps.deployService.receiveAuditJobReport(job, body) });
    } catch (err) {
      if (err instanceof DeployAuditReportError) return c.json({ ok: false, error: err.message }, err.status);
      console.error('[jobAudit] report failed unexpectedly', err);
      return c.json({ ok: false, error: 'The report could not be recorded; see the workspace server log' }, 500);
    }
  });
}
