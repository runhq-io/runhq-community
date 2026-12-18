/**
 * ProjectSetupService — the "magic wand" auto-setup for Preview and Deploy.
 *
 * Backs the wand buttons in Project Settings → Preview and → Deploy. Each wand
 * investigates the project's working folder, gathering a curated set of signal
 * files (package.json, README, Dockerfile / compose, Procfile, Makefile, CI
 * workflows, and platform configs like fly.toml / vercel.json / netlify.toml),
 * plus a shallow directory listing and a package-manager hint derived from the
 * lockfile. That context is handed to a single Claude call through the cloud
 * proxy with a forced tool, so the proposal comes back as validated JSON rather
 * than free text — the exact pattern PrAuditService uses for PR audits.
 *
 * The service only READS the repo and RETURNS a suggestion; it never writes to
 * the project. The client pre-fills the editor with the result and the user
 * reviews/saves, so a wrong guess is always correctable before it takes effect.
 *
 * The reading machinery itself lives in `repoContext.ts`, shared with the
 * Analytics wand: the caps, the fenced blocks and the lockfile hint are the
 * same whatever the question is. What each wand ASKS for is not, so the signal
 * list below stays here.
 *
 * The snapshot and the model call are public ({@link ProjectSetupService.gatherRepoContext},
 * {@link ProjectSetupService.callTool}): an edition's own wands ask their own
 * question of the same snapshot, with the same failure mapping.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  type DeploySetupSuggestion,
  type PreviewSetupSuggestion,
} from '@runhq/server-protocol';
import type { ProjectService } from './TankService.js';
import { ModelCallError, httpFailureOf, type AnswerTool, type ServerModel } from './modelProvider/ModelProvider.js';
import {
  MAX_CONTEXT_CHARS,
  SKIP_DIRS,
  detectPackageManager,
  gatherFiles,
  readWorkflows,
  topLevelListing,
} from './repoContext.js';

const SETUP_MODEL = 'claude-sonnet-4-6';
const SETUP_TIMEOUT_MS = 120_000;

/**
 * Files worth reading verbatim when present, relative to the project folder.
 * Order matters only for readability of the assembled context. README first so
 * the model sees human-written run/deploy notes before machine config.
 */
const SIGNAL_FILES = [
  'README.md', 'README', 'README.rst', 'readme.md',
  'package.json',
  'Dockerfile', 'dockerfile',
  'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml',
  'Procfile',
  'Makefile', 'makefile', 'Taskfile.yml', 'justfile',
  // Platform / deploy configs
  'fly.toml', 'vercel.json', 'netlify.toml', 'render.yaml', 'render.yml',
  'app.json', 'app.yaml', 'railway.json', 'railway.toml',
  'wrangler.toml', 'now.json', 'Capfile',
  // Build / framework config (presence + content both informative)
  'vite.config.ts', 'vite.config.js', 'next.config.js', 'next.config.mjs',
  'nuxt.config.ts', 'svelte.config.js', 'astro.config.mjs', 'angular.json',
  'turbo.json', 'nx.json', 'pnpm-workspace.yaml', 'lerna.json',
  // Non-JS ecosystems
  'pyproject.toml', 'requirements.txt', 'Pipfile', 'manage.py', 'setup.py',
  'Gemfile', 'config.ru',
  'go.mod', 'main.go',
  'Cargo.toml',
  'composer.json',
  'pom.xml', 'build.gradle', 'build.gradle.kts',
  'mix.exs',
] as const;

/**
 * Framework markers worth finding ANYWHERE in the tree, not just at the root.
 *
 * The signal-file pass above only reads the repo root, which is enough to say
 * "this is a Next.js project" but not enough to say WHICH FILE an app's entry is
 * in: in a monorepo the root package.json is a workspace stub and the real app
 * lives at `apps/web/app/layout.tsx`. Naming a path the project does not have
 * is the failure mode that makes an auto-detected answer worse than no answer,
 * so the scan below finds the entry points themselves and reports their real
 * paths. Paths only — contents are never read here, so the cost is a bounded
 * directory walk and the prompt cost is one line per hit.
 */
const MARKER_BASENAMES = new Set([
  // JS/TS entry points and framework configs
  'layout.tsx', 'layout.jsx', 'layout.ts', 'layout.js',
  '_app.tsx', '_app.jsx', '_app.ts', '_app.js',
  '_document.tsx', '_document.jsx',
  '+layout.svelte',
  'index.html', 'app.html',
  'next.config.js', 'next.config.mjs', 'next.config.ts',
  'nuxt.config.ts', 'nuxt.config.js',
  'svelte.config.js', 'svelte.config.ts',
  'vite.config.ts', 'vite.config.js', 'vite.config.mts',
  'astro.config.mjs', 'astro.config.ts',
  'package.json',
  // Server-rendered stacks
  'application.html.erb', 'application.html.haml',
  'base.html',
  'app.blade.php',
  'functions.php', 'wp-config.php',
  'manage.py', 'artisan', 'Gemfile', 'composer.json',
]);

/** How deep the marker walk goes (`apps/web/src/routes/+layout.svelte` is 5 segments). */
const MARKER_MAX_DEPTH = 5;
/** Hard ceiling on directories visited, so a pathological tree cannot stall a request. */
const MARKER_MAX_DIRS = 800;
/** Hard ceiling on reported markers, so the prompt cannot be flooded by a huge repo. */
const MARKER_MAX_HITS = 80;

export interface ProjectSetupServiceDeps {
  projectService: ProjectService;
  /** The server's model (`ModelRouter`). Null disables the wand. */
  model: ServerModel | null;
}

/** Raised for caller-facing failures (no folder, model unavailable) → mapped to 4xx. */
export class ProjectSetupError extends Error {
  /** `code`: a machine-readable reason the client renders its own state for (`ai_sign_in_required`, a billing code). */
  constructor(message: string, readonly status: number = 400, readonly code?: string) {
    super(message);
    this.name = 'ProjectSetupError';
  }
}

const PREVIEW_TOOL = {
  name: 'submit_preview_setup',
  description: 'Submit how to run this project locally so it can be previewed.',
  input_schema: {
    type: 'object',
    properties: {
      terminalCommands: {
        type: 'array',
        description:
          'Commands that start the app locally, in the order they should run. Usually one entry combining install + start (e.g. "pnpm install && pnpm dev"). Leave empty only if the project clearly has no local run step.',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Short label for the terminal tab, e.g. "Dev server".' },
            command: { type: 'string', description: 'Shell command to run in the project folder.' },
          },
          required: ['command'],
        },
      },
      browserUrl: {
        type: 'string',
        description:
          'The local URL the running app is served at, e.g. "http://localhost:5173". Use the framework\'s known default port when the config does not state one. Empty when the project is not a web app.',
      },
      rationale: {
        type: 'string',
        description: 'One sentence: what kind of project this is and why these commands / URL.',
      },
    },
    required: ['terminalCommands', 'rationale'],
  },
} as const;

const DEPLOY_TOOL = {
  name: 'submit_deploy_setup',
  description: 'Submit how this project is deployed.',
  input_schema: {
    type: 'object',
    properties: {
      environments: {
        type: 'array',
        description:
          'Deploy environments detected from CI workflows, platform configs, or deploy scripts. Prefer a single "production" environment unless distinct staging/production targets are clearly present. Leave empty if no deploy method can be determined.',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Environment name, e.g. "production" or "staging".' },
            branch: { type: 'string', description: 'Branch this environment deploys from, e.g. "main". Empty if unknown.' },
            command: { type: 'string', description: 'Shell command that performs the deploy, e.g. "npm run deploy" or "fly deploy".' },
          },
          required: ['name', 'command'],
        },
      },
      confidence: {
        type: 'string',
        enum: ['high', 'medium', 'low'],
        description: 'How confident you are in the detected deploy method.',
      },
      rationale: {
        type: 'string',
        description: 'One or two sentences: how the project deploys and what signal you used.',
      },
    },
    required: ['environments', 'confidence', 'rationale'],
  },
} as const;

export class ProjectSetupService {
  constructor(private deps: ProjectSetupServiceDeps) {}

  async analyzePreview(projectId: string): Promise<PreviewSetupSuggestion> {
    const context = this.gatherRepoContext(projectId);
    const system =
      'You are a senior developer configuring how to run an unfamiliar project locally so a teammate can preview it. ' +
      'Infer the stack from the provided files. Honor explicit instructions in the README and the scripts declared in package.json (or the equivalent task runner). ' +
      'Prefer the project\'s declared dev/start script over guessing. Combine dependency install and start into one command when an install is needed. ' +
      'For the browser URL, use the framework\'s conventional local port when the config does not specify one (e.g. Vite 5173, Next.js 3000, CRA 3000, Django 8000, Rails 3000, Flask 5000). ' +
      'Always answer by calling submit_preview_setup.';
    const user =
      'Here is the project. Determine the command(s) to start it locally and the URL it will be served at.\n\n' + context;

    const raw = await this.callTool<Record<string, unknown>>(PREVIEW_TOOL, system, user, 'Preview Setup');
    return this.sanitizePreview(raw);
  }

  async analyzeDeploy(projectId: string): Promise<DeploySetupSuggestion> {
    const context = this.gatherRepoContext(projectId);
    const system =
      'You are a senior DevOps engineer determining how an unfamiliar project is deployed. ' +
      'Look for deploy scripts in package.json/Makefile, platform configs (fly.toml, vercel.json, netlify.toml, render.yaml, wrangler.toml, app.json), and CI workflows that run on push to a branch. ' +
      'Map each real deploy target to one environment with the branch it ships from and the exact command (or platform CLI invocation) that performs the deploy. ' +
      'Do not invent a deploy method when none is evident — return an empty environments list with low confidence and say so in the rationale. ' +
      'Always answer by calling submit_deploy_setup.';
    const user =
      'Here is the project. Determine how it is deployed and to which environments.\n\n' + context;

    const raw = await this.callTool<Record<string, unknown>>(DEPLOY_TOOL, system, user, 'Deploy Setup');
    return this.sanitizeDeploy(raw);
  }

  // ── repo context gathering ────────────────────────────────────────────────

  private resolveFolder(projectId: string): string {
    if (!this.deps.model) {
      throw new ProjectSetupError('Automatic setup is not available: no AI is configured', 503);
    }
    const project = this.deps.projectService.get(projectId);
    if (!project) throw new ProjectSetupError('Project not found', 404);
    const folder = project.startingFolder;
    if (!folder) {
      throw new ProjectSetupError('Project has no folder — set a project folder first', 409);
    }
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
      throw new ProjectSetupError('Project folder does not exist on disk', 409);
    }
    return folder;
  }

  /**
   * Assemble a bounded text snapshot of the project: a shallow directory
   * listing, the detected package manager, and the contents of any present
   * signal files (including a few CI workflow files), and where the framework
   * entry points sit. Reads are fixed relative names + the workflows directory,
   * so there is no path-traversal surface. Deterministic for a given tree, so a
   * caller may key a memo on it.
   *
   * Throws ProjectSetupError when the wand cannot run: no model, no project, no
   * folder.
   */
  gatherRepoContext(projectId: string): string {
    const folder = this.resolveFolder(projectId);
    const parts: string[] = [];

    parts.push(`# Project directory: ${path.basename(folder)}`);

    const listing = topLevelListing(folder);
    if (listing) parts.push(`## Top-level contents\n${listing}`);

    const manager = detectPackageManager(folder);
    if (manager) parts.push(`## Detected package manager\n${manager}`);

    const { blocks, remaining } = gatherFiles(folder, SIGNAL_FILES, MAX_CONTEXT_CHARS);
    parts.push(...blocks);

    if (remaining > 0) {
      const workflows = readWorkflows(folder, remaining);
      if (workflows) parts.push(workflows);
    }

    const markers = this.findFrameworkMarkers(folder);
    if (markers.length) {
      parts.push(
        '## Framework files present (paths relative to the project root)\n' +
        markers.join('\n'),
      );
    }

    return parts.join('\n\n');
  }

  /**
   * A bounded walk for framework entry points anywhere in the tree.
   *
   * Breadth-first so the shallowest — and therefore most likely primary —
   * matches are the ones that survive the cap, and deterministic (sorted at
   * every level) so the same repo always produces the same context, which is
   * what makes hashing it a usable cache key. Returns paths only; deciding
   * what they mean is the model's job.
   */
  private findFrameworkMarkers(folder: string): string[] {
    const hits: string[] = [];
    const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: folder, rel: '', depth: 0 }];
    let dirsVisited = 0;

    while (queue.length && hits.length < MARKER_MAX_HITS && dirsVisited < MARKER_MAX_DIRS) {
      const { abs, rel, depth } = queue.shift()!;
      dirsVisited++;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        continue; // unreadable directory — not an error, just no signal
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        // Dot-directories are caches and build output (.git, .next, .nuxt,
        // .svelte-kit, .venv, .turbo) — never a project's own source.
        if (entry.name.startsWith('.')) continue;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          if (depth + 1 < MARKER_MAX_DEPTH) queue.push({ abs: path.join(abs, entry.name), rel: childRel, depth: depth + 1 });
        } else if (entry.isFile() && MARKER_BASENAMES.has(entry.name)) {
          if (hits.length >= MARKER_MAX_HITS) break;
          hits.push(childRel);
        }
      }
    }

    return hits;
  }

  // ── model call ────────────────────────────────────────────────────────────

  /**
   * One forced-tool call to the server's model, as a wand makes it. A model
   * refusal comes back as ProjectSetupError with its status and code kept (a
   * credit refusal stays a 402); any other model failure is a 502.
   */
  async callTool<T>(
    tool: AnswerTool,
    system: string,
    user: string,
    agentLabel: string,
  ): Promise<T> {
    try {
      return (await this.deps.model!.structured({
        role: 'analysis',
        caller: agentLabel,
        system,
        user,
        tool,
        maxTokens: 2048,
        model: SETUP_MODEL,
        timeoutMs: SETUP_TIMEOUT_MS,
      })) as T;
    } catch (err) {
      if (!(err instanceof ModelCallError)) throw err;
      // The refusal's own words are what the user needs to read — above all
      // the credit gate's ("Insufficient credits …") and the missing sign-in's.
      // Those keep their status and code so the editor can treat them as what
      // they are; anything else is an upstream failure.
      const { status, code } = httpFailureOf(err);
      throw new ProjectSetupError(status === 502 ? `Setup analysis failed: ${err.message}` : err.message, status, code);
    }
  }

  // ── output sanitization (model is forced onto the schema, but never trusted) ─

  private sanitizePreview(input: Record<string, unknown>): PreviewSetupSuggestion {
    const terminalCommands = Array.isArray(input.terminalCommands)
      ? input.terminalCommands
          .filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null)
          .map((c) => ({
            name: typeof c.name === 'string' && c.name.trim() ? c.name.trim().slice(0, 80) : undefined,
            command: typeof c.command === 'string' ? c.command.trim().slice(0, 2000) : '',
          }))
          .filter((c) => c.command.length > 0)
          .slice(0, 6)
      : [];
    const browserUrlRaw = typeof input.browserUrl === 'string' ? input.browserUrl.trim() : '';
    const browserUrl = browserUrlRaw ? browserUrlRaw.slice(0, 500) : null;
    const rationale = typeof input.rationale === 'string' ? input.rationale.trim().slice(0, 500) : '';
    return { terminalCommands, browserUrl, rationale };
  }

  private sanitizeDeploy(input: Record<string, unknown>): DeploySetupSuggestion {
    const environments = Array.isArray(input.environments)
      ? input.environments
          .filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null)
          .map((e) => ({
            name: typeof e.name === 'string' ? e.name.trim().slice(0, 80) : '',
            branch: typeof e.branch === 'string' ? e.branch.trim().slice(0, 200) : '',
            command: typeof e.command === 'string' ? e.command.trim().slice(0, 2000) : '',
          }))
          .filter((e) => e.name.length > 0 && e.command.length > 0)
          .slice(0, 6)
      : [];
    const confidence: DeploySetupSuggestion['confidence'] =
      input.confidence === 'high' || input.confidence === 'low' ? input.confidence : 'medium';
    const rationale = typeof input.rationale === 'string' ? input.rationale.trim().slice(0, 800) : '';
    return { environments, confidence, rationale };
  }
}
