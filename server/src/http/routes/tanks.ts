import { Hono } from 'hono';
import { randomUUID } from 'crypto';
import path from 'path';
import fs from 'fs';
import { z } from 'zod';
import { DEFAULT_PROJECT_CHANNELS, deployAuditsMissingFixer, slugifyFolderName, stampDeployAuditFixers } from '@runhq/server-protocol';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import { getProjectBaseDir } from '../../config/paths.js';

/** DELETE /tanks/:id body — the caller must confirm by echoing the project name. */
const deleteProjectSchema = z.object({
  name: z.string().trim().min(1),
});

export function createTankRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const {
    config, roleService, projectService, channelService, eventBus, projectSandboxService,
    projectRepoService, previewCommandSetup, coderKinds, pushPreviewSetupProgress, deployEnvironmentChangeLog,
  } = deps;
  const api = new Hono<{ Variables: Variables }>();
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  api.get('/tanks', (c) => {
    if (!projectService) return c.json({ success: false, error: 'Project service not available' }, 503);
    const serverId = c.req.query('serverId') || config.serverId;
    const projects = projectService.list(serverId);
    return c.json({ success: true, data: projects });
  });

  api.get('/tanks/:id', (c) => {
    if (!projectService) return c.json({ success: false, error: 'Project service not available' }, 503);
    const project = projectService.get(c.req.param('id'));
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    return c.json({ success: true, data: project });
  });

  api.post('/tanks', async (c) => {
    if (!projectService) return c.json({ success: false, error: 'Project service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    if (!body.name) return c.json({ success: false, error: 'Name is required' }, 400);
    body.serverId = body.serverId || config.serverId;

    // Every project gets its OWN folder. Prefer an explicit folderName; when a
    // caller omits it (programmatic/legacy clients), fall back to a slug of the
    // project name so startingFolder is never left to default to the shared
    // base dir — that default is exactly what made terminal tabs run from
    // /app/data/home instead of the project's own tree. A name that yields no
    // usable slug falls back to an id-style slug so creation still succeeds with
    // a unique folder; an explicitly-invalid folderName still 400s as before.
    // The mkdir runs BEFORE the DB insert so a filesystem failure leaves no
    // orphan project record — easier than rolling back a half-created project.
    const explicitFolder = typeof body.folderName === 'string' && body.folderName.trim() !== '';
    const slug = slugifyFolderName(explicitFolder ? body.folderName : body.name)
      || (explicitFolder ? '' : `project-${randomUUID().slice(0, 8)}`);
    if (!slug) {
      return c.json({ success: false, error: 'Invalid folder name' }, 400);
    }
    const fullPath = path.join(getProjectBaseDir(), slug);
    // A project's folder becomes the team's work (services/files/PathAuthority.ts)
    // and where its terminals and agents start. Creating one on top of a folder
    // that already holds files (somebody's checkout, the owner's own things in
    // HOME) opens that folder to every member: the owner's and administrators'
    // call, not one "Manage Projects" grants.
    if (folderHoldsFiles(fullPath) && requireServerPermission(c, 'administrator')) {
      return c.json({ success: false, error: `A folder named "${slug}" already exists here. Pick another folder name, or ask an administrator to make a project of it.`, code: 'folder_exists' }, 409);
    }
    try {
      fs.mkdirSync(fullPath, { recursive: true });
    } catch (err) {
      console.error('[Projects] mkdir failed for folder', slug, err);
      return c.json({ success: false, error: 'Failed to create project folder' }, 500);
    }
    const startingFolder: string = fullPath;

    // Strip client-supplied startingFolder/folderName from the spread so the
    // service layer only sees the route-resolved value. startingFolder is an
    // internal-only field; folderName has already been consumed above. The
    // explicit destructure makes this a compile-time guarantee rather than a
    // comment a future contributor could quietly violate.
    const { startingFolder: _startingFolder, folderName: _folderName, ...sanitizedBody } = body;
    const project = projectService.create({ ...sanitizedBody, startingFolder });

    // The filesystem sandbox stays OFF for new projects (`sandbox_enabled = 0`);
    // it is opt-in from the Sandbox UI section. Its allowlist is still seeded
    // here with the Tier 2 dotfiles (.gitconfig, .bashrc, .profile, .zshrc,
    // .npmrc with auth-token detection) so that turning it on later just works,
    // without the user having to hand-build an allowlist for common dev tooling.
    // Wrapped in try/catch — seeding failure must NOT fail project creation; the
    // user can fix it later from the Sandbox UI section.
    if (projectSandboxService && project.startingFolder) {
      try {
        const homeDir = process.env.HOME || '/root';
        projectSandboxService.seedTier2Defaults(project.id, homeDir, 'system');
      } catch (err) {
        console.warn('[Projects] Failed to seed sandbox allowlist defaults for new project', project.id, err);
      }
    }

    // Auto-create the default channels for the new project: the #general
    // chat room plus the typed channels behind the workspace tabs.
    for (const def of DEFAULT_PROJECT_CHANNELS) {
      try {
        const ch = channelService.create({
          serverId: project.serverId,
          name: def.name,
          type: def.type,
          projectId: project.id,
          enabledFeatures: [...def.enabledFeatures],
        }, 'system', 'System');
        eventBus?.emit('channel:change', ch, 'created');
      } catch (err) {
        console.warn(`[Projects] Failed to create default channel '${def.name}' for project ${project.id}:`, err);
      }
    }
    eventBus?.emit('project:change', project, 'created');
    return c.json({ success: true, data: project }, 201);
  });

  api.patch('/tanks/:id', async (c) => {
    if (!projectService) return c.json({ success: false, error: 'Project service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    // Moving a project to another folder decides what the team reaches on the
    // machine (see POST /tanks): administrators only. Settings resend the
    // folder on every save, so only an actual change is judged.
    if (body.startingFolder !== undefined) {
      const current = projectService.get(c.req.param('id'));
      if (!current) return c.json({ success: false, error: 'Project not found' }, 404);
      if (body.startingFolder !== null && typeof body.startingFolder !== 'string') {
        return c.json({ success: false, error: 'startingFolder must be a string or null' }, 400);
      }
      // Judge — and store — one normalized value, so what was checked is what is saved.
      const next: string | null = typeof body.startingFolder === 'string' ? body.startingFolder.trim() || null : null;
      body.startingFolder = next;
      if (next !== (current.startingFolder || null) && requireServerPermission(c, 'administrator')) {
        return c.json({ success: false, error: 'Only an administrator can change a project’s folder.' }, 403);
      }
    }
    // A non-null baseBranchOverride replaces the auto-detected GitHub default
    // branch everywhere `Project.baseBranch` is trusted (PR previews, merge
    // base resolution, worktree base) — an override that doesn't exist on the
    // remote would silently break all of that. Validate against the remote
    // BEFORE persisting; `null` always resets to Auto without a remote call
    // since there's nothing to verify when clearing it. `remoteBranchExists`
    // is tri-state (see ProjectRepoService): `false` means "no such branch",
    // `null` means "couldn't tell" — and null must be treated as a rejection,
    // never as an implicit pass, so a flaky/unreachable remote can never let
    // an unverified override slip through.
    if (body.baseBranchOverride !== undefined && body.baseBranchOverride !== null) {
      // Guard against a non-string JSON value (e.g. an array like `["main"]`,
      // or a number/object) sneaking past this validation: `String(...)` on
      // any of those coerces to something plausible-looking (`String(["main"])
      // === "main"`) rather than throwing, so it would previously reach
      // TankService's `.trim()` call downstream — a method that doesn't exist
      // on those types — and blow up as an unhandled 500 instead of a clean,
      // actionable 400 here at the validation boundary.
      if (typeof body.baseBranchOverride !== 'string') {
        return c.json({ success: false, error: 'baseBranchOverride must be a string or null' }, 400);
      }
      const branch = body.baseBranchOverride.trim();
      if (!branch) {
        body.baseBranchOverride = null;
      } else {
        const exists = projectRepoService
          ? await projectRepoService.remoteBranchExists(c.req.param('id'), branch)
          : null;
        if (exists === false) {
          return c.json({ success: false, error: `Branch '${branch}' does not exist on the remote` }, 400);
        }
        if (exists === null) {
          return c.json(
            { success: false, error: `Couldn't verify branch '${branch}' on the remote — check the GitHub connection and try again` },
            400,
          );
        }
      }
    }
    // An audit's "Fix what it blocks" starts jobs as whoever switched it on:
    // the workspace stamps that here, from the stored config and the caller —
    // a fixer the client names is never taken.
    if (body.deployConfig && typeof body.deployConfig === 'object' && Array.isArray(body.deployConfig.audits)) {
      const userId = c.get('userId');
      const actor = userId ? { userId, userName: c.get('userName') || userId } : null;
      const stored = projectService.get(c.req.param('id'))?.deployConfig?.audits;
      const audits = stampDeployAuditFixers(body.deployConfig.audits, stored, actor);
      const unarmed = deployAuditsMissingFixer(audits);
      if (unarmed.length) {
        return c.json({ success: false, error: `Sign in to switch on Fix what it blocks for ${unarmed.map((a) => a.name).join(', ')}: fix jobs are started as the person who switches it on` }, 401);
      }
      body.deployConfig = { ...body.deployConfig, audits };
    }
    // What the environments were, so the change log records what this save moved (Settings › Deploy sends the whole list).
    const environmentsBefore = body.deployConfig !== undefined
      ? projectService.get(c.req.param('id'))?.deployConfig?.environments ?? []
      : null;
    const project = projectService.update(c.req.param('id'), body);
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    if (environmentsBefore) {
      deployEnvironmentChangeLog?.recordSave(project.id, environmentsBefore, project.deployConfig?.environments ?? [], {
        source: 'person',
        userId: c.get('userId') ?? null,
      });
    }
    // The cloud mirror carries the override so the BE opens pull requests against
    // it (GitHub's push webhook only ever names the repo's own default branch).
    // Re-push the link whenever the override moves, or the cloud keeps opening
    // PRs against the old base until the next server boot backfill.
    if (body.baseBranchOverride !== undefined) {
      void projectRepoService?.resyncCloudLink(project.id).catch((err) => {
        console.warn(`[Projects] failed to re-sync base branch to cloud for ${project.id}:`, err);
      });
    }
    eventBus?.emit('project:change', project, 'updated');
    return c.json({ success: true, data: project });
  });

  // Deleting a project is irreversible and does NOT cascade — channels, jobs,
  // todos and settings reference the project by a plain id column — so the id
  // in the URL alone is deliberately not sufficient to destroy it. The caller
  // must echo back the project's exact name, the same contract GitHub uses for
  // repo deletion. This is enforced here rather than only in the confirm
  // dialog so it also holds for curl, scripts and stale clients: a UI that
  // forgets to ask gets a 400, not a silent deletion.
  api.delete('/tanks/:id', async (c) => {
    if (!projectService) return c.json({ success: false, error: 'Project service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const project = projectService.get(c.req.param('id'));
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = deleteProjectSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ success: false, error: 'Project name is required to confirm deletion' }, 400);
    }
    // Trim both sides: the user pastes or types the name, and a stray edge
    // space is not a meaningful difference. Everything else — including case —
    // must match exactly.
    if (parsed.data.name.trim() !== project.name.trim()) {
      return c.json({ success: false, error: 'Project name does not match' }, 400);
    }

    projectService.delete(project.id);
    eventBus?.emit('project:change', project, 'deleted');
    return c.json({ success: true });
  });

  api.post('/tanks/reorder', async (c) => {
    if (!projectService) return c.json({ success: false, error: 'Project service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    if (!Array.isArray(body.tankIds) || body.tankIds.some((id: unknown) => typeof id !== 'string')) {
      return c.json({ success: false, error: 'tankIds must be an array of project ids' }, 400);
    }
    // Broadcast the moved projects so every other connected client re-sorts
    // immediately, the same way a rename propagates. Reordering used to be
    // silent, leaving other sessions (and other tabs) on the old order until
    // they happened to refetch.
    const reordered = projectService.reorder(config.serverId, body.tankIds);
    for (const project of reordered) eventBus?.emit('project:change', project, 'updated');
    return c.json({ success: true });
  });

  // --- AI preview-command-setup ---
  //
  // Runs the propose→verify→revise loop (`PreviewCommandSetupService`, Task 4)
  // against the requested CLI **kind** (Claude Code / Codex — never an agent
  // entity: `runHeadlessCoder` only ever looks at `run.kind`, and login is a
  // per-KIND credential file, not per-agent) and returns the discovered setup
  // + start commands. Progress is streamed to clients over the same
  // server→client push `pr-audit:updated`/`pr-preview:status` use (see
  // `pushPreviewSetupProgress` wiring in server.ts) so the UI can render a
  // live "reading… / testing… / retrying…" indicator while the (up to
  // MAX_ROUNDS) round trip runs.
  api.post('/tanks/:id/preview/ai-setup', async (c) => {
    if (!projectService || !previewCommandSetup || !coderKinds) {
      return c.json({ success: false, error: 'Not available' }, 503);
    }
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const project = projectService.get(c.req.param('id'));
    if (!project?.startingFolder) return c.json({ success: false, error: 'Project not found' }, 404);
    const body = await c.req.json().catch(() => ({})) as { kind?: string };
    // An explicit `kind` must be logged in — never silently fall back to a
    // different CLI the user didn't pick. Omitting `kind` means "auto-pick",
    // which prefers a logged-in Claude Code, then falls back to a logged-in
    // Codex; if neither is logged in, this is a 400 either way.
    const kinds = coderKinds();
    const requested = body.kind ?? (kinds.find((k) => k.loggedIn && k.kind === 'claude') ?? kinds.find((k) => k.loggedIn))?.kind;
    const chosen = kinds.find((k) => k.kind === requested);
    if (!chosen || !chosen.loggedIn) {
      return c.json({ success: false, error: 'Selected coder is not logged in' }, 400);
    }
    if (previewCommandSetup.isRunning(project.id)) {
      return c.json({ success: false, error: 'AI preview setup already running for this project' }, 409);
    }
    // The project's own base branch (its override when set), not the repo's
    // GitHub default — the AI preview setup must start from the same branch every
    // other RunHQ path bases work on.
    const baseBranch = project.baseBranch ?? project.github?.defaultBranch ?? 'main';
    try {
      const result = await previewCommandSetup.setup({
        projectId: project.id,
        startingFolder: project.startingFolder,
        baseBranch,
        kind: chosen.kind,
        onProgress: (p) => pushPreviewSetupProgress?.(project.id, p),
      });
      return c.json({ success: true, data: result });
    } catch (err) {
      return c.json({ success: false, error: err instanceof Error ? err.message : 'AI setup failed' }, 502);
    }
  });

  // GET the two CLI kinds (Claude Code / Codex) + their login state, so the
  // "Set up with AI" picker can render options and their disabled state
  // without depending on the project having any coder agent entities.
  api.get('/tanks/:id/preview/coder-kinds', async (c) => {
    if (!projectService || !coderKinds) return c.json({ success: false, error: 'Not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const project = projectService.get(c.req.param('id'));
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    return c.json({ success: true, data: coderKinds() });
  });

  // --- Permission Overrides ---

  api.get('/tanks/:id/permissions', (c) => {
    const overrides = roleService.getProjectOverrides(c.req.param('id'));
    return c.json({ success: true, data: overrides });
  });

  api.put('/tanks/:id/permissions/:roleId', async (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    const override = roleService.setProjectOverride(c.req.param('id'), {
      roleId: c.req.param('roleId'),
      allow: body.allow,
      deny: body.deny,
    });
    return c.json({ success: true, data: override });
  });

  api.delete('/tanks/:id/permissions/:roleId', (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const result = roleService.removeProjectOverride(c.req.param('id'), c.req.param('roleId'));
    return c.json({ success: result });
  });

  return api;
}

/** Whether `dir` exists and has anything in it (a directory that is not empty, or something that is not a directory). */
function folderHoldsFiles(dir: string): boolean {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) return true;
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}
