/**
 * The git module — the project's repository, branches, pull requests and PR
 * audits, read from the same services the HTTP routes read.
 *
 * Readiness is computed from what is actually on disk and in the project
 * row: no folder or no `.git` is `not_configured` (the step is `git init`
 * or creating the project from a GitHub repo); a repo without a GitHub link
 * is `partial` (jobs cannot open PRs and audits cannot run until the link
 * exists); a linked repo is `ready`. The open-PR count in the facts is a
 * courtesy from GitHub: it rides along when the cloud answers inside a small
 * budget and is simply absent otherwise — the verdict never waits on GitHub
 * and never turns a slow broker into "no pull requests".
 *
 * `read_file` and `search_code` sit behind `manage_agent`, the gate the blob
 * and file-search routes use, so the assistant can show a caller exactly
 * the source the Files tab would show them and nothing more.
 */

import { READ_TOOL, type ModuleReadiness, type PrAudit, type RepoCommit, type RepoPullRequest, type RepoStatus } from '@runhq/server-protocol';
import { RepoNoFolderError, RepoRefError } from '../../services/repo/ProjectRepoService.js';
import type { ServerToolResult } from '../AssistantToolRegistry.js';
import type { ModuleDeps } from './index.js';
import { unavailable, type AssistantModule, type ServerTool, type ToolContext } from './types.js';
import { asUntrustedData } from '../outsiderText.js';
import { REPO_PRIVATE_MESSAGE } from '../../services/repo/RepoPrivacy.js';

export type GitModuleDeps = Pick<ModuleDeps, 'projectRepoService' | 'projectService' | 'listPullRequests' | 'prAuditService' | 'searchProjectFiles' | 'repoPrivacy' | 'jobPrivacy'>;

/** Every list read stops here and pages with `cursor`. */
const MAX_LIST = 100;
/** `read_file` returns at most this much text; the model asks again with a narrower read for more. */
const MAX_FILE_CHARS = 20_000;
/** Issues per audit in a listing — enough to reason from, not the whole review. */
const MAX_AUDIT_ISSUES = 20;
/** How long readiness waits for GitHub's open-PR count before reporting without it. */
const OPEN_PULLS_BUDGET_MS = 5_000;

const PULL_STATES = ['open', 'closed', 'all'] as const;
type PullState = (typeof PULL_STATES)[number];

export function buildGitModule(deps: GitModuleDeps): AssistantModule {
  const repo = required(deps, 'projectRepoService');
  const projects = required(deps, 'projectService');
  const listPullRequests = required(deps, 'listPullRequests');
  const audits = required(deps, 'prAuditService');
  const searchProjectFiles = required(deps, 'searchProjectFiles');
  const repoPrivacy = deps.repoPrivacy ?? null;
  /**
   * A private browser job's branch, PR or commits, for anyone but its member (services/repo/RepoPrivacy.ts): the ref
   * to read AS (a canonical commit sha once any job is private, never the model's expression), or the refusal.
   */
  const readableRef = async (projectId: string, ctx: ToolContext, ref: string): Promise<{ ref: string } | { error: ServerToolResult }> => {
    if (!repoPrivacy) return { ref };
    const readable = await repoPrivacy.readable(projectId, ctx.caller.userId, ref);
    return readable.ok ? { ref: readable.ref } : { error: fail(REPO_PRIVATE_MESSAGE, 'A teammate’s private job') };
  };

  const gitLog: ServerTool = {
    definition: {
      name: 'git_log',
      label: 'Reading the git log',
      annotations: READ_TOOL,
      description:
        'Commits of a project\'s repository, newest first: sha, author, time, subject and change stats. ' +
        '`branch` narrows to one branch (default: the checked-out one); `limit` ≤ 100; pass back `cursor` for the next page.',
      input_schema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          branch: { type: 'string', description: 'Branch or ref to walk from; default the current branch.' },
          limit: { type: 'number' },
          cursor: { type: 'string', description: 'The `cursor` of the previous page.' },
        },
        required: ['projectId'],
      },
    },
    run: (input, ctx) =>
      withProject(input, async (projectId) => {
        const limit = clampLimit(input.limit, MAX_LIST);
        const cursor = str(input.cursor);
        const asked = cursor ?? str(input.branch);
        const at = await readableRef(projectId, ctx, asked ?? 'HEAD');
        if ('error' in at) return at.error;
        const walkFrom = asked === undefined && at.ref === 'HEAD' ? undefined : at.ref;
        // A cursor is the last sha of the previous page, and `git log <sha>`
        // starts AT that commit — so one extra row covers the cursor commit
        // itself, and one more tells whether a further page exists.
        const rows = await repoRead(() => repo.listCommits(projectId, { limit: limit + 1 + (cursor ? 1 : 0), branch: walkFrom }));
        if ('error' in rows) return rows.error;
        const fresh = cursor && rows.value[0]?.sha === cursor ? rows.value.slice(1) : rows.value;
        const page = fresh.slice(0, limit).map((c) => commitRow(c, ctx.unattended));
        const next = fresh.length > limit ? page[page.length - 1]?.sha : undefined;
        return { ok: true, result: { commits: page, ...(next ? { cursor: next } : {}) }, summary: `Read ${count(page.length, 'commit')}` };
      }),
  };

  const listPulls: ServerTool = {
    definition: {
      name: 'list_pull_requests',
      label: 'Reading pull requests',
      annotations: READ_TOOL,
      description:
        'Pull requests of the linked GitHub repository: number, title, state (open | closed | merged), draft flag, author, branches and URL. ' +
        '`state` is open (default), closed or all; `limit` ≤ 100; pass back `cursor` for the next page. Fails when GitHub is not linked.',
      input_schema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          state: { type: 'string', description: 'open | closed | all' },
          limit: { type: 'number' },
          cursor: { type: 'string' },
        },
        required: ['projectId'],
      },
    },
    run: (input, ctx) =>
      withProject(input, async (projectId) => {
        const state = input.state === undefined ? 'open' : pullState(input.state);
        if (!state) return fail(`state must be one of ${PULL_STATES.join(', ')}`, 'Unknown pull request state');
        const project = projects.get(projectId);
        if (!project) return fail('No such project', 'Unknown project');
        if (!project.github) return fail('GitHub is not linked');
        let pulls: RepoPullRequest[];
        try {
          pulls = await listPullRequests(projectId, state);
        } catch (err) {
          return fail(errorMessage(err), 'Could not read pull requests');
        }
        if (repoPrivacy) pulls = repoPrivacy.filterBranches(ctx.caller.userId, pulls, (p) => p.headRef);
        const { rows, cursor } = paginate(pulls, input);
        return { ok: true, result: { pulls: rows.map((p) => pullRow(p, ctx.unattended)), ...(cursor ? { cursor } : {}) }, summary: `Listed ${count(rows.length, 'pull request')}` };
      }),
  };

  const listAudits: ServerTool = {
    definition: {
      name: 'list_pr_audits',
      label: 'Reading PR audits',
      annotations: READ_TOOL,
      description:
        'AI audits of a project\'s pull requests, newest first: PR number, status, verdict (pass | fail), summary and up to 20 issues each ' +
        '(severity, title, file, line). `limit` ≤ 100; pass back `cursor` for the next page.',
      input_schema: {
        type: 'object',
        properties: { projectId: { type: 'string' }, limit: { type: 'number' }, cursor: { type: 'string' } },
        required: ['projectId'],
      },
    },
    run: (input, ctx) =>
      withProject(input, async (projectId) => {
        const userId = ctx.caller.userId;
        let all = audits.listForProject(projectId).sort((a, b) => b.updatedAt - a.updatedAt);
        if (repoPrivacy) all = repoPrivacy.filterBranches(userId, all, (a) => a.headRef);
        if (deps.jobPrivacy) all = all.filter((a) => !a.jobId || deps.jobPrivacy!.canSee(userId, a.jobId));
        const { rows, cursor } = paginate(all, input);
        return { ok: true, result: { audits: rows.map((a) => auditRow(a, ctx.unattended)), ...(cursor ? { cursor } : {}) }, summary: `Listed ${count(rows.length, 'audit')}` };
      }),
  };

  const readFile: ServerTool = {
    definition: {
      name: 'read_file',
      label: 'Reading a file',
      annotations: READ_TOOL,
      description:
        'One file of the repository at a ref (default HEAD): its text, size and whether it is binary. ' +
        '`maxChars` ≤ 20000 caps the text; `truncated` says the file has more. Requires manage_agent.',
      input_schema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          path: { type: 'string', description: 'Path from the repository root.' },
          ref: { type: 'string', description: 'Branch, tag or sha; default HEAD.' },
          maxChars: { type: 'number' },
        },
        required: ['projectId', 'path'],
      },
    },
    run: (input, ctx) =>
      withProject(input, async (projectId) => {
        const refusal = requireFileAccess(ctx);
        if (refusal) return refusal;
        const path = str(input.path);
        if (!path) return fail('path is required', 'Missing file path');
        const ref = str(input.ref) ?? 'HEAD';
        const at = await readableRef(projectId, ctx, ref);
        if ('error' in at) return at.error;
        const maxChars = clampLimit(input.maxChars, MAX_FILE_CHARS);
        const blob = await repoRead(() => repo.getBlob(projectId, at.ref, path));
        if ('error' in blob) return blob.error;
        const { content, size, isBinary, tooLarge, sha } = blob.value;
        const text = content.slice(0, maxChars);
        return {
          ok: true,
          result: { path, ref, sha, content: text, truncated: content.length > text.length, size, isBinary, tooLarge },
          summary: `Read ${path}${content.length > text.length ? ' (truncated)' : ''}`,
        };
      }),
  };

  const searchCode: ServerTool = {
    definition: {
      name: 'search_code',
      label: 'Searching the code',
      annotations: READ_TOOL,
      description:
        'Lines in the project folder matching `query` (plain text unless `regex` is true), as file, line and content. ' +
        '`glob` narrows the files (e.g. "src/**/*.ts"); `limit` ≤ 100; `truncated` says the scan stopped early. Requires manage_agent.',
      input_schema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          query: { type: 'string' },
          glob: { type: 'string' },
          regex: { type: 'boolean' },
          limit: { type: 'number' },
        },
        required: ['projectId', 'query'],
      },
    },
    run: (input, ctx) =>
      withProject(input, async (projectId) => {
        const refusal = requireFileAccess(ctx);
        if (refusal) return refusal;
        const query = str(input.query);
        if (!query) return fail('query is required', 'Missing query');
        // The project folder as checked out: refused when its HEAD is a private job's alone.
        const head = await readableRef(projectId, ctx, 'HEAD');
        if ('error' in head) return head.error;
        const limit = clampLimit(input.limit, MAX_LIST);
        const found = await searchProjectFiles(projectId, query, { glob: str(input.glob), regex: input.regex === true, limit, asUserId: ctx.caller.userId });
        // The route already applied the scan budgets and the cap; only the
        // fields a model reads are passed on (no highlight ranges).
        const matches = found.matches.map((m) => ({ file: m.file, line: m.line, content: m.content }));
        return { ok: true, result: { matches, truncated: found.truncated }, summary: `Found ${count(matches.length, 'match', 'matches')}` };
      }),
  };

  return {
    id: 'git',
    describe:
      "Git: the project's repository, branches, PRs and PR audits. Jobs push branches and open PRs when GitHub is linked. " +
      'Reads: git_log, list_pull_requests, list_pr_audits, read_file, search_code (the last two need manage_agent; a coder agent has its own file tools). ' +
      'Actions: open_pull_request (from a job), audit_pull_request, fix_pull_request_audit and resolve_pull_request_conflicts (each starts a coder job), ' +
      'start_pr_preview, merge_pull_request and close_pull_request (only on the user\'s explicit ask).',
    readiness: async ({ projectId }) => {
      const project = projects.get(projectId);
      if (!project) return unavailable('No such project');
      const link = project.github ?? null;
      const repoName = link ? `${link.repoOwner}/${link.repoName}` : null;
      const baseBranch = project.baseBranch ?? null;

      let status: RepoStatus;
      try {
        status = await repo.getStatus(projectId);
      } catch (err) {
        if (err instanceof RepoNoFolderError) status = { isGitRepo: false, currentBranch: null, head: null };
        else return unavailable(`Could not read the repository: ${errorMessage(err)}`);
      }
      const facts: ModuleReadiness['facts'] = { currentBranch: status.currentBranch, baseBranch, repo: repoName };

      if (!status.isGitRepo) {
        return {
          state: 'not_configured',
          summary: 'No git repository yet.',
          missing: [
            {
              what: 'Initialize git',
              where: { kind: 'project_tab', projectId, tab: 'preview' },
              how: 'Open a terminal in the Preview tab and run `git init`, or create the project from a GitHub repo (open_new_project)',
              requires: 'manage_project',
              tool: 'open_new_project',
            },
          ],
          facts,
        };
      }
      const on = status.currentBranch ? ` on ${status.currentBranch}` : '';
      if (!link) {
        return {
          state: 'partial',
          summary: `Git repository${on}; GitHub is not linked, so jobs cannot open PRs and audits cannot run.`,
          missing: [
            {
              what: 'Link GitHub',
              where: { kind: 'project_settings', projectId, section: 'github', focus: 'github-link' },
              how: 'Install the RunHQ GitHub app on the repo and pick it; jobs then open PRs and audits run',
              requires: 'manage_project',
            },
          ],
          facts,
        };
      }
      const openPulls = await withinBudget(() => listPullRequests(projectId, 'open'), OPEN_PULLS_BUDGET_MS);
      if (openPulls) facts.openPulls = openPulls.length;
      const pulls = openPulls ? `, ${count(openPulls.length, 'open pull request')}` : '';
      return { state: 'ready', summary: `Git repository${on}, linked to ${repoName}${pulls}.`, missing: [], facts };
    },
    tools: [gitLog, listPulls, listAudits, readFile, searchCode],
  };
}

// ---------------------------------------------------------------------------
// Rows — the slice of each record the model reasons from.
// ---------------------------------------------------------------------------

/**
 * Repository text is anyone's who can push to it or open a PR from a fork —
 * a commit's author and message, a PR's title, author and branch, an audit
 * written from their diff: for an unattended turn, data inside the block,
 * never prose (R99, R99b). A person reads it as it is.
 */
function commitRow(c: RepoCommit, unattended: boolean) {
  return asUntrustedData({ sha: c.sha, shortSha: c.shortSha, author: c.author, timestamp: c.timestamp, subject: c.subject, stats: c.stats ?? null }, ['author', 'subject'], unattended);
}

/** A pull request as this turn may read it: title, author and head branch are the contributor's (R99, R99b). */
function pullRow(p: RepoPullRequest, unattended: boolean) {
  return asUntrustedData({
    number: p.number,
    title: p.title,
    state: p.state,
    isDraft: p.isDraft,
    author: p.author,
    headRef: p.headRef,
    baseRef: p.baseRef,
    url: p.url,
    mergedAt: p.mergedAt ?? null,
  }, ['title', 'author', 'headRef'], unattended);
}

/** An audit as this turn may read it: its summary and issue titles are written from the contributor's diff, its branch is theirs (R99b). */
function auditRow(a: PrAudit, unattended: boolean) {
  return asUntrustedData({
    prNumber: a.prNumber,
    status: a.status,
    verdict: a.verdict,
    summary: a.summary,
    headRef: a.headRef,
    error: a.error,
    issues: a.issues.slice(0, MAX_AUDIT_ISSUES).map((i) => asUntrustedData({ severity: i.severity, title: i.title, file: i.file ?? null, line: i.line ?? null }, ['title'], unattended)),
  }, ['summary', 'headRef'], unattended);
}

// ---------------------------------------------------------------------------
// Shared mechanics — input reading, refusals, paging, repo error mapping.
// ---------------------------------------------------------------------------

/** A dep the module cannot run without; its absence is a wiring bug in `buildModules`, reported at construction. */
function required<K extends keyof GitModuleDeps>(deps: GitModuleDeps, key: K): NonNullable<GitModuleDeps[K]> {
  const value = deps[key];
  if (!value) throw new Error(`The git module needs ModuleDeps.${key}`);
  return value;
}

function fail(error: string, summary = error): ServerToolResult {
  return { ok: false, result: { error }, summary };
}

/** Every tool starts the same way: a project id, or a refusal the model can act on. */
async function withProject(input: Record<string, unknown>, run: (projectId: string) => Promise<ServerToolResult>): Promise<ServerToolResult> {
  const projectId = str(input.projectId);
  if (!projectId) return fail('projectId is required', 'Missing project id');
  return run(projectId);
}

/** The blob and file-search routes' gate, applied before any file leaves the repository. */
function requireFileAccess(ctx: ToolContext): ServerToolResult | null {
  return ctx.reads.hasServerPermission(ctx.caller, 'manage_agent') ? null : fail('You cannot read project files', 'Not allowed to read files');
}

/**
 * Repo reads fail in two ways the model should hear about as refusals, not
 * crashes: the project has no folder yet, or the ref/path it asked for does
 * not exist (`RepoRefError` carries the code the route would 4xx with).
 * Anything else is a real fault and propagates to the registry's catch.
 */
async function repoRead<T>(read: () => Promise<T>): Promise<{ value: T } | { error: ServerToolResult }> {
  try {
    return { value: await read() };
  } catch (err) {
    if (err instanceof RepoNoFolderError) return { error: fail('This project has no folder yet', 'Project has no folder') };
    if (err instanceof RepoRefError) return { error: { ok: false, result: { error: err.message, code: err.code }, summary: err.message } };
    throw err;
  }
}

/**
 * Offset paging over a list that is already in memory (pull requests from
 * the broker, audits from the DB): the cursor is the index of the next row,
 * present only when a next row exists.
 */
function paginate<T>(all: T[], input: Record<string, unknown>): { rows: T[]; cursor?: string } {
  const limit = clampLimit(input.limit, MAX_LIST);
  const offset = offsetCursor(input.cursor);
  const rows = all.slice(offset, offset + limit);
  const end = offset + rows.length;
  return end < all.length ? { rows, cursor: String(end) } : { rows };
}

function offsetCursor(value: unknown): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(n) ? n : 0;
}

/**
 * A best-effort read: its value when it settles inside `ms`, otherwise
 * nothing — a rejection and a timeout look the same to the caller, and the
 * timer is cleared either way so a fast answer leaves nothing behind.
 */
async function withinBudget<T>(read: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([read().catch(() => undefined), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function pullState(value: unknown): PullState | undefined {
  return (PULL_STATES as readonly unknown[]).includes(value) ? (value as PullState) : undefined;
}

function clampLimit(value: unknown, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : max;
  return Math.max(1, Math.min(max, n));
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
