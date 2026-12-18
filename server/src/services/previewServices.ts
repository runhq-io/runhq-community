/**
 * Shared preview services — the daemons a project's previews all depend on.
 *
 * A "service" is Postgres, ClickHouse, Redis: one per machine, shared by the
 * main checkout and every worktree. They are deliberately NOT preview-slot
 * processes. `PreviewSlotService` holds no reference to anything in here, so no
 * slot transition — swap, idle reap, TTL reap, stop — can close them.
 *
 * That structural separation is the point. When services were ordinary terminal
 * tabs, the same list held `pg_ctlcluster 15 main start` and `npm run dev`, and
 * a slot that tore down its occupant's sessions would have taken the project's
 * database with it.
 */
import type { Project } from '@runhq/server-protocol';

/**
 * Terminal-session owner for a project's shared services.
 *
 * Distinct from every channel a preview slot spawns onto (a job's channel, or
 * `preview-slot:<projectId>`) so the two can never collide.
 */
export function serviceChannelId(projectId: string): string {
  return `preview-services:${projectId}`;
}

/** Narrow structural interface — only what this module needs from TerminalSessionManager. */
export interface TerminalManagerForServices {
  getSessionsForAgent(agentId: string): Array<{ id: string; commandId?: string }>;
  createSession(agentId: string, opts?: {
    cwd?: string; source?: string; label?: string; projectId?: string; commandId?: string;
  }): string;
  write(sessionId: string, data: string): void;
}

export interface PreviewServicesDeps {
  serverId: string;
  projectService: { list(serverId: string): Project[] };
  terminalManager: TerminalManagerForServices;
}

/**
 * Start every project's shared services, once.
 *
 * Idempotent by `commandId`: calling it again after a reconnect or a re-boot
 * hook is a no-op rather than a second Postgres fighting for the same port and
 * data directory.
 */
export function startPreviewServices(deps: PreviewServicesDeps): { started: string[]; skipped: string[] } {
  const started: string[] = [];
  const skipped: string[] = [];

  for (const project of deps.projectService.list(deps.serverId)) {
    const services = project.previewServices ?? [];
    if (services.length === 0) continue;

    const owner = serviceChannelId(project.id);
    const live = new Set(
      deps.terminalManager
        .getSessionsForAgent(owner)
        .map((s) => s.commandId)
        .filter((id): id is string => typeof id === 'string'),
    );

    for (const svc of services) {
      const commandId = `preview-service:${svc.id}`;
      if (live.has(commandId)) { skipped.push(svc.id); continue; }

      const sessionId = deps.terminalManager.createSession(owner, {
        cwd: project.startingFolder ?? undefined,
        source: 'preview-service',
        label: svc.name ?? 'Service',
        projectId: project.id,
        commandId,
      });
      deps.terminalManager.write(sessionId, svc.command.replace(/\r?\n/g, '\r') + '\r');
      live.add(commandId); // guard against duplicate ids within this same pass
      started.push(svc.id);
    }
  }

  return { started, skipped };
}
