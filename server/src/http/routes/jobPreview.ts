import type { Context, Hono } from 'hono';
import type { Project } from '@runhq/server-protocol';
import {
  DEPLOY_SETTINGS_PERMISSION as MANAGE_PROJECT, DEPLOY_SETTINGS_PERMISSION_LABEL as MANAGE_PROJECT_LABEL, type DeployAccess,
} from '../../services/deployEnvironments/deployAccess.js';
import { addPreviewTabs, previewTabsOf } from '../../services/projectTabs.js';
import { JobRouteError, authorizeProjectJob, readJsonObject, type ProjectJobRec } from './jobProjectRoute.js';

// ---------------------------------------------------------------------------
// `runhq preview <verb>` — a job's coder reads its project's Preview tabs (the
// pages the Preview shows and the dev-server terminals it keeps running, set in
// Settings › Tabs) and, when the person who STARTED the job may manage the
// project, adds one. A coder that built the app is the one that knows what it
// serves (`vite` on 5173, `next dev` on 3000, a Python app on 8000): the
// Preview follows what the app actually runs, instead of a port someone guessed
// up front.
//
//   GET  /jobs/:id/preview/tabs    the preview tabs + whether this job may add one
//   POST /jobs/:id/preview/tabs    { url?, command?, name? }: add a page and/or a terminal
//
// The gate is `runhq deploy`'s (jobDeploy.ts): the job's own token, a trusted
// job, the job's own project; reading is every such job's (every member reads
// the same rows, `GET /tanks`); adding needs `manage_project` — what
// `PATCH /tanks/:id` checks — held by the job's starter, never taken from the
// request. A job nobody started has no one whose permission it could use.
//
// NOT here, by design: removing or rewriting a tab. A tab a person set up stays
// theirs to change in Settings › Tabs; an addition is harmless to undo there.
//
// Answers: `{ ok: true, data }` or `{ ok: false, error }`, which the CLI prints.
// Routes are relative (`/jobs/...`); createJobRoutes mounts them under `/api`.
// ---------------------------------------------------------------------------

interface PreviewJobRec extends ProjectJobRec {
  startedByUserId?: string | null;
}

export interface JobPreviewRouteDeps {
  /** Null: no secret on this server, so no job token verifies (services/jobReadyToken.ts). */
  jobReadyTokenSecret: string | null;
  jobService: { get(id: string): PreviewJobRec | null | undefined };
  projectService: {
    get(id: string): Project | null | undefined;
    update(id: string, input: { tabs: Project['tabs'] }): Project | null;
  };
  /** The broadcast `PATCH /tanks/:id` sends, so every open Preview picks the tab up. */
  emitProjectChange: (project: Project) => void;
  /** Whether a person (the job's starter) holds manage_project. */
  access: DeployAccess;
}

const WHAT = 'Preview commands';

const ADDABLE = ['url', 'command', 'name'] as const;

function fail(c: Context, err: unknown) {
  if (err instanceof JobRouteError) return c.json({ ok: false, error: err.message }, err.status);
  console.error('[jobPreview] unexpected failure', err);
  return c.json({ ok: false, error: 'The preview request failed unexpectedly; see the workspace server log' }, 502);
}

export function registerJobPreviewRoutes(app: Hono<any>, deps: JobPreviewRouteDeps): void {
  const { access } = deps;
  const route = (handler: (c: Context, project: Project, job: PreviewJobRec) => unknown) => async (c: Context) => {
    try {
      const { projectId, job } = authorizeProjectJob(c, deps, WHAT) as { job: PreviewJobRec; projectId: string };
      const project = deps.projectService.get(projectId);
      if (!project) throw new JobRouteError('this job\'s project no longer exists', 404);
      return c.json({ ok: true, data: await handler(c, project, job) });
    } catch (err) {
      return fail(c, err);
    }
  };

  const starterOf = (job: PreviewJobRec) => {
    const userId = job.startedByUserId ?? null;
    return { userId, name: userId ? access.nameOf(userId) ?? userId : null, allowed: userId ? access.mayManage(userId) : false };
  };

  /** Why this job may not add a tab, naming the permission and who has it. */
  const refusal = (job: PreviewJobRec): string => {
    const starter = starterOf(job);
    const perm = `${MANAGE_PROJECT_LABEL} (${MANAGE_PROJECT})`;
    const holders = access.holders();
    const who = holders.length
      ? `Members who have it: ${holders.join(', ')}, and the workspace owner.`
      : 'Only the workspace owner has it.';
    const by = starter.userId ? `${starter.name} does not have it` : 'RunHQ started this job, not a person';
    return `To add Preview tabs, the person who started this job needs ${perm}, and ${by}. ${who} ` +
      'Ask one of them to add the tab in Settings › Tabs.';
  };

  app.get('/jobs/:id/preview/tabs', route((_c, project, job) => {
    const starter = starterOf(job);
    return {
      tabs: previewTabsOf(project),
      update: {
        allowed: starter.allowed,
        permission: MANAGE_PROJECT,
        startedBy: starter.name,
        ...(starter.allowed ? {} : { reason: refusal(job) }),
      },
    };
  }));

  app.post('/jobs/:id/preview/tabs', route(async (c, before, job) => {
    if (!starterOf(job).allowed) throw new JobRouteError(refusal(job), 403);
    const body = await readJsonObject(c);
    const unknown = Object.keys(body).filter((k) => !(ADDABLE as readonly string[]).includes(k));
    if (unknown.length) throw new JobRouteError(`cannot set ${unknown.join(', ')}: a Preview tab takes ${ADDABLE.join(', ')}`, 400);
    for (const k of ADDABLE) {
      if (body[k] !== undefined && typeof body[k] !== 'string') throw new JobRouteError(`${k} must be a string`, 400);
    }
    // Read again after the body: a save that landed while it arrived is kept. Nothing awaits from here to the write.
    const project = deps.projectService.get(before.id);
    if (!project) throw new JobRouteError('this job\'s project no longer exists', 404);
    const result = addPreviewTabs(project, body as { url?: string; command?: string; name?: string });
    if (typeof result === 'string') throw new JobRouteError(result, 400);
    if (result.added.length === 0) return { added: [], tabs: previewTabsOf(project) };
    const saved = deps.projectService.update(project.id, { tabs: result.tabs });
    if (!saved) throw new JobRouteError('this job\'s project no longer exists', 404);
    deps.emitProjectChange(saved);
    return { added: result.added, tabs: previewTabsOf(saved) };
  }));
}
