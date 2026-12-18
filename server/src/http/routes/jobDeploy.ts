import type { Context, Hono } from 'hono';
import type { DeployEnvironmentChange, Project } from '@runhq/server-protocol';
import type { DeployService } from '../../services/DeployService.js';
import type { DeployEnvironmentChangeLog } from '../../services/deployEnvironments/DeployEnvironmentChangeLog.js';
import {
  DEPLOY_SETTINGS_PERMISSION, DEPLOY_SETTINGS_PERMISSION_LABEL, type DeployAccess,
} from '../../services/deployEnvironments/deployAccess.js';
import {
  EDITABLE_ENVIRONMENT_FIELDS, applyEnvironmentUpdate, deployRecordView, diffEnvironment, environmentView, findEnvironment,
  newEnvironment, readEnvironmentFields,
} from '../../services/deployEnvironments/environmentEdit.js';
import type { SaveDeployEnvironments } from '../../services/deployEnvironments/saveDeployEnvironments.js';
import { JobRouteError, authorizeProjectJob, readJsonObject, type ProjectJobRec } from './jobProjectRoute.js';

// ---------------------------------------------------------------------------
// `runhq deploy <verb>` — a job's coder reads its project's deploy
// environments (Settings › Deploy) and, when the person who STARTED the job may
// manage the project, adds one or changes one. A coder editing `scripts/deploy*.sh` sees
// which environments run them and with which commands; a fix-failed-tests job
// reads the exact test command it is fixing.
//
//   GET   /jobs/:id/deploy/environments        every environment + whether this job may change them
//   POST  /jobs/:id/deploy/environments        add one (the assistant's add_deploy_environment:
//                                              environmentEdit.ts newEnvironment)
//   GET   /jobs/:id/deploy/environments/:env   one, by id or name, with its change history (manage_project)
//   PATCH /jobs/:id/deploy/environments/:env   change only the fields passed (the assistant's
//                                              update_deploy_environment: environmentEdit.ts)
//   GET   /jobs/:id/deploy/history?limit=      recent deploys: env, outcome, commit, test outcome
//
// The gate (jobProjectRoute.ts): the job's own token, a trusted job, the job's
// own project. Reading the environments is every such job's: every member of
// the workspace reads the same rows (`GET /tanks`). Changing one, and reading
// deploy history or an environment's change history, or adding one, need `manage_project` —
// as `PATCH /tanks/:id` and the `GET /projects/:id/deploy/…` reads do — held by the job's starter, checked
// here and never taken from the request. A job nobody started (RunHQ's own)
// has no one whose permission it could use.
//
// Every change is recorded in the environment's change log as `job`, with the
// job and its starter, and the answer carries each field before and after,
// which the CLI prints into the job's chat.
//
// NOT here, by design: deploying (merge-driven deploys stay with Settings ›
// Deploy › Automation, production is a person's decision), and removing an
// environment (losing one, with its history and the audits scoped to it, is the
// settings page's to do). Adding one is here: setting a project up to deploy is
// a task a person hands a coder, and the result is only a configuration — it
// ships nothing until a person deploys or turns on Deploy after merging.
//
// Answers: `{ ok: true, data }` or `{ ok: false, error }`, which the CLI prints.
// Routes are relative (`/jobs/...`); createJobRoutes mounts them under `/api`.
// ---------------------------------------------------------------------------

interface DeployJobRec extends ProjectJobRec {
  startedByUserId?: string | null;
}

export interface JobDeployRouteDeps {
  /** Null: no secret on this server, so no job token verifies (services/jobReadyToken.ts). */
  jobReadyTokenSecret: string | null;
  jobService: { get(id: string): DeployJobRec | null | undefined };
  projectService: { get(id: string): Project | null | undefined };
  /** Null where this server cannot store environments: changes are refused, reads still work. */
  saveDeployEnvironments: SaveDeployEnvironments | null;
  changeLog: Pick<DeployEnvironmentChangeLog, 'listForEnvironment'> | null;
  deployService: Pick<DeployService, 'listHistory'> | null;
  access: DeployAccess;
}

const WHAT = 'Deploy commands';

/** The default and the most `runhq deploy history` lists. */
export const MAX_HISTORY = 50;
/** How many of an environment's changes `runhq deploy env <id>` shows. */
export const ENV_CHANGES_SHOWN = 20;

function fail(c: Context, err: unknown) {
  if (err instanceof JobRouteError) return c.json({ ok: false, error: err.message }, err.status);
  console.error('[jobDeploy] unexpected failure', err);
  return c.json({ ok: false, error: 'The deploy request failed unexpectedly; see the workspace server log' }, 502);
}

export function registerJobDeployRoutes(app: Hono<any>, deps: JobDeployRouteDeps): void {
  const { access } = deps;
  const authorize = (c: Context) => authorizeProjectJob(c, deps, WHAT) as { job: DeployJobRec; projectId: string };
  const route = (handler: (c: Context, project: Project, job: DeployJobRec) => unknown) => async (c: Context) => {
    try {
      const { projectId, job } = authorize(c);
      const project = deps.projectService.get(projectId);
      if (!project) throw new JobRouteError('this job\'s project no longer exists', 404);
      return c.json({ ok: true, data: await handler(c, project, job) });
    } catch (err) {
      return fail(c, err);
    }
  };

  /** The person whose permission this job acts with, and whether they hold it. */
  const starterOf = (job: DeployJobRec) => {
    const userId = job.startedByUserId ?? null;
    return { userId, name: userId ? access.nameOf(userId) ?? userId : null, allowed: userId ? access.mayManage(userId) : false };
  };

  /** Why this job may not do `what` ("change deploy environments"), naming the permission and who has it. */
  const refusal = (job: DeployJobRec, what: string): string => {
    const starter = starterOf(job);
    const perm = `${DEPLOY_SETTINGS_PERMISSION_LABEL} (${DEPLOY_SETTINGS_PERMISSION})`;
    const holders = access.holders();
    const who = holders.length
      ? `Members who have it: ${holders.join(', ')}, and the workspace owner.`
      : 'Only the workspace owner has it.';
    if (!starter.userId) {
      return `To ${what}, the person who started this job needs ${perm}, and RunHQ started this job, not a person. ${who} ` +
        'Ask one of them to make the change in Settings › Deploy.';
    }
    return `To ${what}, the person who started this job needs ${perm}, and ${starter.name} does not have it. ${who} ` +
      `Ask one of them to make the change in Settings › Deploy, or to give ${starter.name} a role with ${DEPLOY_SETTINGS_PERMISSION_LABEL} in Settings › Roles.`;
  };

  const requireManage = (job: DeployJobRec, what: string) => {
    if (!starterOf(job).allowed) throw new JobRouteError(refusal(job, what), 403);
  };

  const environmentOf = (project: Project, ref: string | undefined) => {
    const found = findEnvironment(project.deployConfig?.environments ?? [], ref ?? '');
    if (typeof found === 'string') throw new JobRouteError(found, 404);
    return found;
  };

  app.get('/jobs/:id/deploy/environments', route((_c, project, job) => {
    const starter = starterOf(job);
    return {
      environments: (project.deployConfig?.environments ?? []).map((e) => environmentView(e, project)),
      update: {
        allowed: starter.allowed && deps.saveDeployEnvironments !== null,
        permission: DEPLOY_SETTINGS_PERMISSION,
        startedBy: starter.name,
        ...(starter.allowed ? {} : { reason: refusal(job, 'add or change deploy environments') }),
      },
    };
  }));

  // The environment is every job's to read; its change history (commands before and after, who changed them) is
  // behind the same gate as `GET /projects/:id/deploy/environments/:envId/changes`: null, with why, otherwise.
  app.get('/jobs/:id/deploy/environments/:env', route((c, project, job) => {
    const env = environmentOf(project, c.req.param('env'));
    const allowed = starterOf(job).allowed;
    return {
      environment: environmentView(env, project),
      changes: allowed ? deps.changeLog?.listForEnvironment(project.id, env.id, ENV_CHANGES_SHOWN) ?? [] : null,
      ...(allowed ? {} : { changesRefused: refusal(job, 'read an environment\'s change history') }),
    };
  }));

  app.post('/jobs/:id/deploy/environments', route(async (c, before, job) => {
    requireManage(job, 'add deploy environments');
    if (!deps.saveDeployEnvironments) throw new JobRouteError('Saving deploy environments is not available on this server', 503);
    const body = await readJsonObject(c);
    const unknown = Object.keys(body).filter((k) => !(EDITABLE_ENVIRONMENT_FIELDS as readonly string[]).includes(k));
    if (unknown.length) {
      throw new JobRouteError(`cannot set ${unknown.join(', ')}: a new environment takes ${EDITABLE_ENVIRONMENT_FIELDS.join(', ')}`, 400);
    }
    // Read again after the body, as the change does: nothing awaits from here to the write.
    const project = deps.projectService.get(before.id);
    if (!project) throw new JobRouteError('this job\'s project no longer exists', 404);
    const current = project.deployConfig?.environments ?? [];
    const env = newEnvironment(body, current);
    if (typeof env === 'string') throw new JobRouteError(env, 400);
    const saved = deps.saveDeployEnvironments(project.id, [...current, env], { source: 'job', userId: job.startedByUserId ?? null, jobId: job.id });
    const stored = saved?.environments.find((e) => e.id === env.id);
    if (!saved || !stored) throw new JobRouteError('this job\'s project no longer exists', 404);
    const record: DeployEnvironmentChange | null = saved.changes.find((r) => r.environmentId === env.id) ?? null;
    return { environment: environmentView(stored, project), changes: record?.changes ?? [], record };
  }));

  app.patch('/jobs/:id/deploy/environments/:env', route(async (c, before, job) => {
    requireManage(job, 'change deploy environments');
    if (!deps.saveDeployEnvironments) throw new JobRouteError('Saving deploy environments is not available on this server', 503);
    const body = await readJsonObject(c);
    const unknown = Object.keys(body).filter((k) => !(EDITABLE_ENVIRONMENT_FIELDS as readonly string[]).includes(k));
    if (unknown.length) {
      throw new JobRouteError(`cannot set ${unknown.join(', ')}: an environment's ${EDITABLE_ENVIRONMENT_FIELDS.join(', ')} can be changed`, 400);
    }
    const fields = readEnvironmentFields(body);
    if (typeof fields === 'string') throw new JobRouteError(fields, 400);
    if (Object.keys(fields).length === 0) throw new JobRouteError('nothing to change: pass at least one field', 400);

    // Read again after the body: a save that landed while it arrived is kept, not overwritten. Nothing awaits from
    // here to the write, so nothing else can land in between.
    const project = deps.projectService.get(before.id);
    if (!project) throw new JobRouteError('this job\'s project no longer exists', 404);
    const current = project.deployConfig?.environments ?? [];
    const existing = environmentOf(project, c.req.param('env'));
    const updated = applyEnvironmentUpdate(existing, fields);
    if (diffEnvironment(existing, updated).length === 0) {
      return { environment: environmentView(existing, project), changes: [], record: null };
    }
    const saved = deps.saveDeployEnvironments(
      project.id,
      current.map((e) => (e.id === existing.id ? updated : e)),
      { source: 'job', userId: job.startedByUserId ?? null, jobId: job.id },
    );
    const stored = saved?.environments.find((e) => e.id === existing.id);
    if (!saved || !stored) throw new JobRouteError('this job\'s project no longer exists', 404);
    const record: DeployEnvironmentChange | null = saved.changes.find((r) => r.environmentId === existing.id) ?? null;
    return { environment: environmentView(stored, project), changes: record?.changes ?? [], record };
  }));

  app.get('/jobs/:id/deploy/history', route((c, project, job) => {
    requireManage(job, 'read deploy history');
    if (!deps.deployService) throw new JobRouteError('Deploy history is not available on this server', 503);
    const raw = c.req.query('limit');
    const n = raw === undefined ? MAX_HISTORY : Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new JobRouteError('--limit is a whole number of deploys, 1 or more', 400);
    return { deploys: deps.deployService.listHistory(project.id).slice(0, Math.min(n, MAX_HISTORY)).map(deployRecordView) };
  }));
}
