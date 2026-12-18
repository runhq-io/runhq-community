/**
 * The module list, `get_project_readiness`, and the prompt rendering.
 *
 * `buildModules(deps)` is the ONE place the modules are assembled; server.ts
 * hands it the workspace services and gets back the list the tool registry
 * and the system prompt both consume, so a module cannot be advertised in
 * the prompt without its tools being callable, or the other way round.
 *
 * `get_project_readiness` is the model's first read on any "what is missing /
 * set X up / why can't I see Y" question: one call, every module, from real
 * state. It fans out with `allSettled` on purpose — one module that throws
 * (an unreachable service, a repo folder gone) must not hide the others that
 * can answer; it comes back as `unavailable` with its own message.
 */

import { READ_TOOL, type AssistantModuleId, type DeploySetupSuggestion, type ModuleReadiness, type RepoPullRequest } from '@runhq/server-protocol';
import type { DeployService } from '../../services/DeployService.js';
import type { SearchMatch } from '../../services/FileService.js';
import type { JobService } from '../../services/JobService.js';
import type { ProjectService } from '../../services/TankService.js';
import type { PrAuditService } from '../../services/github/PrAuditService.js';
import type { ProjectRepoService } from '../../services/repo/ProjectRepoService.js';
import type { TabLayoutService } from '../../services/TabLayoutService.js';
import type { ChatAutomationService } from '../../services/ChatAutomationService.js';
import type { SaveDeployEnvironments } from '../../services/deployEnvironments/saveDeployEnvironments.js';
import { buildAutomationsModule } from './automations.js';
import { buildDeployModule } from './deploy.js';
import { buildGitModule } from './git.js';
import { buildJobsModule } from './jobs.js';
import { buildTasksModule } from './tasks.js';
import { buildToolsModule } from './tools.js';
import { unavailable, type AssistantModule, type ServerTool } from './types.js';

/**
 * The workspace services the modules read. Every field is optional so each
 * module can be wired independently as it lands; a module whose deps are
 * absent is simply not built (server.ts passes what it has, never a stub).
 */
export interface ModuleDeps {
  /** jobs: the job row, its latest conversation and that conversation's messages. */
  jobService?: Pick<JobService, 'get' | 'getLatestConversation' | 'getMessages'>;
  /**
   * jobs: who may read which job (services/privacy/JobPrivacy.ts). The assistant reads for the person it answers: a
   * teammate's private job reaches it redacted (that it exists, its name and status), and its chat not at all.
   * Absent on a server without it (no job can be private there).
   */
  jobPrivacy?: Pick<import('../../services/privacy/JobPrivacy.js').JobPrivacy, 'forViewer' | 'canSee'>;
  /**
   * git: what of the repository is a private browser job's (services/repo/RepoPrivacy.ts): its branches, pull requests
   * and the commits only they hold are refused to the person the assistant answers unless the job is theirs (or
   * shared, to read). Absent on a server where no job can be private.
   */
  repoPrivacy?: import('../../services/repo/RepoPrivacy.js').RepoPrivacy;
  /** git: repository status, log and blobs of a project's folder. */
  projectRepoService?: Pick<ProjectRepoService, 'getStatus' | 'listCommits' | 'getBlob'>;
  /** git, deploy: the project row (GitHub link, deploy config). */
  projectService?: Pick<ProjectService, 'get'>;
  /** git: the linked repo's pull requests via the cloud broker — the same call the `/repo/pulls` route makes. */
  listPullRequests?: (projectId: string, state: 'open' | 'closed' | 'all') => Promise<RepoPullRequest[]>;
  /** git: PR audits recorded for a project. */
  prAuditService?: Pick<PrAuditService, 'listForProject'>;
  /** git: the `/files/search` route's own search (`searchProjectFolder`), rooted at the project's folder. */
  searchProjectFiles?: (
    projectId: string,
    query: string,
    /** `asUserId`: who is asking — the search reads only files they may (services/files/PathAuthority.ts). */
    opts: { glob?: string; regex?: boolean; limit?: number; asUserId: string },
  ) => Promise<{ matches: SearchMatch[]; truncated: boolean }>;
  /** deploy: past deploys, newest first. */
  deployService?: Pick<DeployService, 'listHistory'>;
  /** deploy: the AI detection behind `POST /projects/:id/setup/analyze-deploy`. */
  analyzeDeploySetup?: (projectId: string) => Promise<DeploySetupSuggestion>;
  /**
   * deploy: store a project's deploy environments — what `PATCH /tanks/:id { deployConfig }` does, without the HTTP:
   * the service's sanitizing write, then the `project:change` broadcast every open settings page and store listens to.
   * Records what moved in the environments' change log, as `actor`. Returns the environments as stored, or null when
   * the project is gone. The module checks `manage_project` (the route's gate) before calling it.
   */
  saveDeployEnvironments?: SaveDeployEnvironments;
  /**
   * tools: the ASKING USER's persisted tool strip for a project — the one
   * place that knows which tools they have to hand here. Read-only: the
   * module reports from it, and the strip itself is written in the browser
   * (`enable_tool`) through the same route the library's own buttons use.
   */
  tabLayoutService?: Pick<TabLayoutService, 'get'>;
  /**
   * automations: what a chat is WAITING for — the triggers and schedules armed
   * in it, read and written as the caller. The module is the only way a turn
   * can arrange for the conversation to carry on without a person in it.
   */
  chatAutomationService?: Pick<ChatAutomationService, 'create' | 'list' | 'get' | 'delete'>;
}

/**
 * The modules this server can run, in the order the prompt lists them: the
 * shared ones, with the edition's own (`editionModules`: the cloud's widget,
 * users, sales, marketing and revenue) between deploy and automations.
 *
 * A module whose deps are missing is left out rather than built half-blind:
 * the prompt then does not advertise it, `get_project_readiness` does not
 * report on it, and nothing promises a read that would only ever say
 * "not available". The git factory throws on missing deps for that reason —
 * the gate here is what keeps it honest.
 */
export function buildModules(deps: ModuleDeps, editionModules: readonly AssistantModule[] = []): AssistantModule[] {
  // The library first: what the product can do at all frames every module
  // under it, and it is the one that stops the model inventing a capability.
  const modules: AssistantModule[] = [];
  if (deps.tabLayoutService) modules.push(buildToolsModule(deps));
  modules.push(buildTasksModule(deps), buildJobsModule(deps));
  if (deps.projectRepoService && deps.projectService && deps.listPullRequests && deps.prAuditService && deps.searchProjectFiles) {
    modules.push(buildGitModule(deps));
  }
  if (deps.projectService) modules.push(buildDeployModule(deps));
  modules.push(...editionModules);
  if (deps.chatAutomationService) modules.push(buildAutomationsModule(deps));
  return modules;
}

/** `get_project_readiness {projectId}` — every module's readiness in one read. */
export function readinessTool(modules: AssistantModule[]): ServerTool {
  return {
    definition: {
      name: 'get_project_readiness',
      label: 'Checking what is set up',
      annotations: READ_TOOL,
      description:
        `What is set up for a project, module by module (${modules.map((m) => m.id).join(', ')}): ` +
        'the state of each, what is missing, and exactly where and how to complete it — a `navigate` target (often with a `focus` anchor), ' +
        'who may do it, and the tool that does it when one exists. Call it first on any "what are we missing", "set up X" or ' +
        '"why can\'t I see X" question, and again after the user says a step is done. Quote its facts.',
      input_schema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
    },
    run: async (input, ctx) => {
      const projectId = typeof input.projectId === 'string' && input.projectId.length > 0 ? input.projectId : undefined;
      if (!projectId) return { ok: false, result: { error: 'projectId is required' }, summary: 'Missing project id' };
      if (!ctx.reads.getProject(projectId)) return { ok: false, result: { error: 'No such project' }, summary: 'Unknown project' };

      const settled = await Promise.allSettled(modules.map((m) => m.readiness({ ...ctx, projectId })));
      const result: Partial<Record<AssistantModuleId, ModuleReadiness>> = {};
      settled.forEach((outcome, i) => {
        result[modules[i].id] = outcome.status === 'fulfilled' ? outcome.value : unavailable(errorMessage(outcome.reason));
      });
      const n = modules.length;
      return { ok: true, result: { modules: result }, summary: `Checked readiness of ${n} module${n === 1 ? '' : 's'}` };
    },
  };
}

/** The MODULES block of the system prompt: one line per module, its id then its own words. */
export function renderModuleDescriptions(modules: AssistantModule[]): string {
  if (modules.length === 0) return '- none registered on this server';
  return modules.map((m) => `- ${m.id}: ${m.describe}`).join('\n');
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
