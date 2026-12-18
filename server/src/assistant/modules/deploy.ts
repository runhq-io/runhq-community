/**
 * The deploy module — named environments (branch + command, tests first),
 * the deploys that ran, and the AI detection that proposes environments for
 * a project that has none yet.
 *
 * The environment read hands back each environment's whole configuration —
 * the deploy and test commands, the branch it ships, its site URL — because
 * the model cannot change a configuration it cannot see.
 *
 * One environment is added or edited here, on the server
 * (`add_deploy_environment`, `update_deploy_environment`): a field the call
 * does not name keeps its stored value, and every other environment is left
 * as it is, so a one-environment change never has to restate the rest. The
 * whole-list replace (`save_deploy_environments`, for saving what
 * `analyze_deploy_setup` detected), `deploy_project` and `create_project` run
 * in the browser and are declared in the protocol — this module only names
 * them in `describe` and points the readiness step at `analyze_deploy_setup`
 * as the tool that starts setup.
 *
 * Permission follows the HTTP routes exactly: the environment list is open
 * to anyone who can see the project (`GET /tanks` hands every member the
 * same rows, commands included, and the Deploy settings tab shows them),
 * while history, analysis and writes need `manage_project`, the capability
 * that edits deploy settings (`PATCH /tanks/:id`). Readiness never throws on
 * a permission miss — a member without it still learns that environments
 * exist; the history facts stay null and the summary says which permission
 * would reveal them.
 *
 * Each dependency is optional so server.ts can pass what it has: a missing
 * one turns its tool into an honest "not available on this server" instead
 * of a fabricated empty answer.
 */

import {
  ACTION_TOOL, DEPLOY_SUCCESS_ACTIONS, READ_TOOL,
  type DeployEnvironment, type DeploySetupSuggestion,
  type MissingStep, type ModuleReadiness,
} from '@runhq/server-protocol';
import {
  applyEnvironmentUpdate, deployRecordView, environmentView, newEnvironment, readEnvironmentFields,
} from '../../services/deployEnvironments/environmentEdit.js';
import type { ServerToolResult } from '../AssistantToolRegistry.js';
import type { ModuleDeps } from './index.js';
import { unavailable, type AssistantModule, type ServerTool, type ToolContext } from './types.js';

export type DeployModuleDeps = Pick<ModuleDeps, 'deployService' | 'projectService' | 'analyzeDeploySetup' | 'saveDeployEnvironments'>;

/** The page cap of `list_deploys`; the tool hands back a `cursor` when history runs past it. */
export const MAX_DEPLOYS = 50;

const HISTORY_PERMISSION = 'manage_project';

const CONFIG_UNAVAILABLE = 'Deploy configuration is not available on this server';
const HISTORY_UNAVAILABLE = 'Deploy history is not available on this server';
const ANALYSIS_UNAVAILABLE = 'Deploy analysis is not available on this server';
const SAVE_UNAVAILABLE = 'Saving deploy environments is not available on this server';

/** The fields one environment is written with — shared by the add and update schemas so they cannot drift. */
const ENVIRONMENT_FIELDS = {
  name: { type: 'string', description: 'e.g. "staging", "production".' },
  branch: { type: 'string', description: 'The branch this environment ships, e.g. "main". Empty: the project\'s base branch.' },
  command: { type: 'string', description: 'Shell command that performs the deploy; may span lines.' },
  testCommand: { type: 'string', description: 'Shell command run first; a non-zero exit stops the deploy. Empty: no test phase.' },
  url: { type: 'string', description: 'Where the environment is reachable, e.g. "https://staging.example.com". Empty: none.' },
  onDeploySuccess: {
    type: 'string',
    enum: [...DEPLOY_SUCCESS_ACTIONS],
    description: 'What a successful deploy does to merged tasks: none | promote (mark deployed) | promote_and_close (also close their jobs).',
  },
} as const;

export function buildDeployModule(deps: DeployModuleDeps): AssistantModule {
  /** The configured environments, or null when this server cannot read the project row. */
  const environmentsOf = (projectId: string) => {
    if (!deps.projectService) return null;
    return deps.projectService.get(projectId)?.deployConfig?.environments ?? [];
  };

  /** One environment as the model reads it (environmentEdit.ts, the same view a job's `runhq deploy envs` prints). */
  const environmentRow = (env: DeployEnvironment, projectId: string) => environmentView(env, deps.projectService?.get(projectId));

  /**
   * The gate and the write every environment edit shares: `manage_project`, as on `PATCH /tanks/:id`, then the
   * environments as `change` would leave them, stored. `change` returns the new list and the id of the row it
   * wrote, or the refusal sentence.
   */
  const writeEnvironments = (
    input: Record<string, unknown>,
    ctx: ToolContext,
    verb: 'Added' | 'Updated',
    change: (current: DeployEnvironment[]) => { environments: DeployEnvironment[]; id: string } | string,
  ): ServerToolResult => {
    const projectId = requireProject(input, ctx);
    if (typeof projectId !== 'string') return projectId;
    if (!ctx.reads.hasServerPermission(ctx.caller, HISTORY_PERMISSION)) {
      return { ok: false, result: { error: `You cannot change deploy environments (needs ${HISTORY_PERMISSION})` }, summary: 'Deploy settings not permitted' };
    }
    const current = environmentsOf(projectId);
    if (!current || !deps.saveDeployEnvironments) return { ok: false, result: { error: SAVE_UNAVAILABLE }, summary: 'Deploy settings unavailable' };
    const next = change(current);
    if (typeof next === 'string') return { ok: false, result: { error: next }, summary: 'Deploy environment not saved' };
    const stored = deps.saveDeployEnvironments(projectId, next.environments, { source: 'assistant', userId: ctx.caller.userId });
    const saved = stored?.environments.find((e) => e.id === next.id);
    if (!saved) return { ok: false, result: { error: 'No such project' }, summary: 'Unknown project' };
    return { ok: true, result: { environment: environmentRow(saved, projectId) }, summary: `${verb} deploy environment ${saved.name}` };
  };

  const listDeployEnvironments: ServerTool = {
    definition: {
      name: 'list_deploy_environments',
      label: 'Reading deploy environments',
      annotations: READ_TOOL,
      description:
        'The deploy environments configured for a project, each with its whole configuration: id, name, branch (empty = the ' +
        'project\'s base branch; `deploysBranch` is the branch it actually ships), the deploy `command`, the `testCommand` that ' +
        'gates it (null = no test phase), the site `url`, and what a successful deploy does to its tasks ' +
        '(`onDeploySuccess`: none | promote | promote_and_close). Empty means none are set up yet.',
      input_schema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
    },
    run: async (input, ctx) => {
      const projectId = requireProject(input, ctx);
      if (typeof projectId !== 'string') return projectId;
      const environments = environmentsOf(projectId);
      if (!environments) return { ok: false, result: { error: CONFIG_UNAVAILABLE }, summary: 'Deploy configuration unavailable' };
      const envs = environments.map((e) => environmentRow(e, projectId));
      return { ok: true, result: { environments: envs }, summary: `Listed ${plural(envs.length, 'environment')}` };
    },
  };

  const listDeploys: ServerTool = {
    definition: {
      name: 'list_deploys',
      label: 'Reading deploy history',
      annotations: READ_TOOL,
      description:
        'Past and running deploys of a project, newest first: environment, branch, outcome (running | success | failure | cancelled), ' +
        'start and finish times, the commit that shipped and the test phase outcome. ' +
        '`limit` ≤ 50; pass the returned `cursor` for the next page. ' +
        `Requires ${HISTORY_PERMISSION}.`,
      input_schema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          limit: { type: 'number', description: `At most this many deploys (default and maximum ${MAX_DEPLOYS}).` },
          cursor: { type: 'string', description: 'The `cursor` of the previous page, to continue after it.' },
        },
        required: ['projectId'],
      },
    },
    run: async (input, ctx) => {
      const projectId = requireProject(input, ctx);
      if (typeof projectId !== 'string') return projectId;
      if (!ctx.reads.hasServerPermission(ctx.caller, HISTORY_PERMISSION)) {
        return { ok: false, result: { error: `You cannot view deploy history (needs ${HISTORY_PERMISSION})` }, summary: 'Deploy history not visible' };
      }
      if (!deps.deployService) return { ok: false, result: { error: HISTORY_UNAVAILABLE }, summary: 'Deploy history unavailable' };

      const all = deps.deployService.listHistory(projectId);
      const limit = clampLimit(input.limit, MAX_DEPLOYS);
      // The cursor is the id of the last row the previous page showed. History
      // is newest-first and grows at the front, so an offset would skip or
      // repeat rows whenever a deploy started between pages; an id does not.
      const cursor = typeof input.cursor === 'string' && input.cursor.length > 0 ? input.cursor : undefined;
      const after = cursor ? all.findIndex((r) => r.id === cursor) : -1;
      const start = after + 1;
      const page = all.slice(start, start + limit);
      const more = start + page.length < all.length;
      const deploys = page.map(deployRecordView);
      const summary = more || start > 0 ? `Listed ${deploys.length} of ${plural(all.length, 'deploy')}` : `Listed ${plural(deploys.length, 'deploy')}`;
      return { ok: true, result: more ? { deploys, cursor: page[page.length - 1].id } : { deploys }, summary };
    },
  };

  const analyzeDeploySetup: ServerTool = {
    definition: {
      name: 'analyze_deploy_setup',
      label: 'Analyzing how the project deploys',
      annotations: READ_TOOL,
      description:
        'Detect how a project deploys by reading its repository (deploy configs, scripts, CI): suggested environments (name, branch, command), ' +
        'a confidence, and the rationale. Slow (up to ~30 s). Changes nothing — hand the result to save_deploy_environments after the user agrees. ' +
        `Requires ${HISTORY_PERMISSION}.`,
      input_schema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
    },
    run: async (input, ctx) => {
      const projectId = requireProject(input, ctx);
      if (typeof projectId !== 'string') return projectId;
      if (!ctx.reads.hasServerPermission(ctx.caller, HISTORY_PERMISSION)) {
        return { ok: false, result: { error: `You cannot analyze deploy setup (needs ${HISTORY_PERMISSION})` }, summary: 'Deploy analysis not permitted' };
      }
      if (!deps.analyzeDeploySetup) return { ok: false, result: { error: ANALYSIS_UNAVAILABLE }, summary: 'Deploy analysis unavailable' };
      const suggestion = await deps.analyzeDeploySetup(projectId);
      return { ok: true, result: suggestion, summary: suggestionSummary(suggestion) };
    },
  };

  const addDeployEnvironment: ServerTool = {
    definition: {
      name: 'add_deploy_environment',
      label: 'Adding a deploy environment',
      annotations: ACTION_TOOL,
      description:
        'Add ONE deploy environment to a project; every existing environment is left as it is. Returns the new environment ' +
        'with its id. Its name must not be one another environment of the project has. Confirm the commands with the user before adding. The test command, when given, must pass before the ' +
        `deploy command runs. Requires ${HISTORY_PERMISSION}.`,
      input_schema: {
        type: 'object',
        properties: { projectId: { type: 'string' }, ...ENVIRONMENT_FIELDS },
        required: ['projectId', 'name', 'command'],
      },
    },
    attendedOnly: true,
    run: async (input, ctx) =>
      writeEnvironments(input, ctx, 'Added', (current) => {
        const env = newEnvironment(input, current);
        return typeof env === 'string' ? env : { environments: [...current, env], id: env.id };
      }),
  };

  const updateDeployEnvironment: ServerTool = {
    definition: {
      name: 'update_deploy_environment',
      label: 'Updating a deploy environment',
      annotations: ACTION_TOOL,
      description:
        'Change ONE deploy environment: only the fields you pass change, everything else (its other fields, every other ' +
        'environment, its color and deploy history) is kept. Pass an empty string to clear `testCommand`, `url`, or `branch` ' +
        '(back to the base branch). `environmentId` comes from list_deploy_environments. Confirm command changes with the ' +
        `user first. Requires ${HISTORY_PERMISSION}.`,
      input_schema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          environmentId: { type: 'string', description: 'From list_deploy_environments.' },
          ...ENVIRONMENT_FIELDS,
        },
        required: ['projectId', 'environmentId'],
      },
    },
    attendedOnly: true,
    run: async (input, ctx) =>
      writeEnvironments(input, ctx, 'Updated', (current) => {
        const id = typeof input.environmentId === 'string' ? input.environmentId.trim() : '';
        if (!id) return 'environmentId is required';
        const existing = current.find((e) => e.id === id);
        if (!existing) return `No deploy environment with id ${id} — copy it from list_deploy_environments`;
        const fields = readEnvironmentFields(input);
        if (typeof fields === 'string') return fields;
        if (Object.keys(fields).length === 0) return 'Nothing to change — pass at least one field';
        const updated = applyEnvironmentUpdate(existing, fields);
        return { environments: current.map((e) => (e.id === id ? updated : e)), id };
      }),
  };

  return {
    id: 'deploy',
    describe:
      'Deploy: named environments (branch + command, tests first). Reads: list_deploy_environments, list_deploys, analyze_deploy_setup. ' +
      'Actions: add_deploy_environment and update_deploy_environment change one environment; save_deploy_environments replaces the whole list ' +
      '(e.g. with what analyze_deploy_setup detected); deploy_project. Projects: create_project makes a blank project; open_new_project opens the dialog for a GitHub-backed one.',
    readiness: async (ctx) => {
      const environments = environmentsOf(ctx.projectId);
      if (!environments) return unavailable(CONFIG_UNAVAILABLE);

      if (environments.length === 0) {
        return {
          state: 'not_configured',
          summary: 'No deploy environments are configured, so nothing can be deployed from RunHQ yet.',
          missing: [addEnvironmentStep(ctx.projectId)],
          facts: { environments: 0, lastOutcome: null, lastAt: null },
        };
      }

      const names = environments.map((e) => `${e.name} (${e.branch})`).join(', ');
      const base = `${plural(environments.length, 'deploy environment')} configured: ${names}.`;
      const facts: ModuleReadiness['facts'] = { environments: environments.length, lastOutcome: null, lastAt: null };

      if (!ctx.reads.hasServerPermission(ctx.caller, HISTORY_PERMISSION)) {
        return { state: 'ready', summary: `${base} Deploy history needs ${HISTORY_PERMISSION}, which you do not have.`, missing: [], facts };
      }
      if (!deps.deployService) {
        return { state: 'ready', summary: `${base} ${HISTORY_UNAVAILABLE}.`, missing: [], facts };
      }
      const [last] = deps.deployService.listHistory(ctx.projectId);
      if (!last) return { state: 'ready', summary: `${base} No deploys yet.`, missing: [], facts };

      facts.lastOutcome = last.outcome;
      facts.lastAt = last.startedAt;
      const when = new Date(last.startedAt).toISOString();
      return { state: 'ready', summary: `${base} Last deploy: ${last.outcome} to ${last.environmentName} at ${when}.`, missing: [], facts };
    },
    tools: [listDeployEnvironments, listDeploys, analyzeDeploySetup, addDeployEnvironment, updateDeployEnvironment],
  };
}

/** The one step out of `not_configured`: detect, then save — or add by hand on the settings page. */
function addEnvironmentStep(projectId: string): MissingStep {
  return {
    what: 'Add a deploy environment',
    where: { kind: 'project_settings', projectId, section: 'deploy', focus: 'deploy-environments' },
    how: 'Run analyze_deploy_setup to detect how the project deploys, then save_deploy_environments (or add_deploy_environment for one the user describes) — or add one by hand in Project settings › Deploy',
    tool: 'analyze_deploy_setup',
    requires: HISTORY_PERMISSION,
  };
}

function suggestionSummary(s: DeploySetupSuggestion): string {
  if (s.environments.length === 0) return `Could not determine how the project deploys (${s.confidence} confidence)`;
  return `Detected ${plural(s.environments.length, 'deploy environment')} (${s.confidence} confidence)`;
}

/** The project id from the input, or the refusal to return when it is missing or names no project. */
function requireProject(input: Record<string, unknown>, ctx: ToolContext): string | ServerToolResult {
  const projectId = typeof input.projectId === 'string' && input.projectId.length > 0 ? input.projectId : undefined;
  if (!projectId) return { ok: false, result: { error: 'projectId is required' }, summary: 'Missing project id' };
  if (!ctx.reads.getProject(projectId)) return { ok: false, result: { error: 'No such project' }, summary: 'Unknown project' };
  return projectId;
}

function clampLimit(value: unknown, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : max;
  return Math.max(1, Math.min(max, n));
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}
