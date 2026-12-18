import type { Database } from 'better-sqlite3';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * API-shaped allowlist entry: includes the row id so UI clients can delete by id.
 * Distinct from {@link SandboxAllowlistEntry}, which is the spawn-pipeline shape
 * (no id, only what bwrap argv needs).
 */
export interface AllowlistEntryDTO {
  id: number;
  hostPath: string;
  sandboxPath: string;
  mode: 'ro' | 'rw';
  tier: 2 | 3;
}

export interface ProjectSandboxStateDTO {
  projectId: string;
  enabled: boolean;
  trusted: boolean;
  allowlist: AllowlistEntryDTO[];
}

const DENYLIST_PREFIXES = [
  '/proc',
  '/sys',
  '/dev',
  '/var/run/docker.sock',
  '/run/docker.sock',
];

export class ProjectSandboxService {
  constructor(private sqlite: Database) {}

  /**
   * The two sandbox flags only, without the allowlist fetch+map that {@link getState}
   * pays. `WorktreeAccessGuard.isGitControlProtected` calls this on EVERY file-tool
   * op for a trusted job (including sandbox-disabled projects), so it must be a single
   * indexed lookup — using the full `getState` there did a wasted allowlist query per
   * op. Returns null for an unknown project (caller decides the fail-closed posture).
   */
  getFlags(projectId: string): { enabled: boolean; trusted: boolean } | null {
    const row = this.sqlite
      .prepare(`SELECT sandbox_enabled, sandbox_trusted FROM projects WHERE id = ?`)
      .get(projectId) as { sandbox_enabled: number; sandbox_trusted: number } | undefined;
    if (!row) return null;
    return { enabled: row.sandbox_enabled === 1, trusted: row.sandbox_trusted === 1 };
  }

  getState(projectId: string): ProjectSandboxStateDTO {
    const row = this.sqlite
      .prepare(`SELECT sandbox_enabled, sandbox_trusted FROM projects WHERE id = ?`)
      .get(projectId) as { sandbox_enabled: number; sandbox_trusted: number } | undefined;

    if (!row) throw new Error(`Project not found: ${projectId}`);

    const allowlist = this.sqlite
      .prepare(`SELECT id, host_path, sandbox_path, mode, tier FROM project_sandbox_allowlist WHERE project_id = ? ORDER BY id`)
      .all(projectId) as Array<{ id: number; host_path: string; sandbox_path: string; mode: 'ro' | 'rw'; tier: 2 | 3 }>;

    return {
      projectId,
      enabled: row.sandbox_enabled === 1,
      trusted: row.sandbox_trusted === 1,
      allowlist: allowlist.map((r) => ({
        id: r.id,
        hostPath: r.host_path,
        sandboxPath: r.sandbox_path,
        mode: r.mode,
        tier: r.tier,
      })),
    };
  }

  setEnabled(projectId: string, enabled: boolean): void {
    if (enabled) {
      const row = this.sqlite
        .prepare(`SELECT starting_folder FROM projects WHERE id = ?`)
        .get(projectId) as { starting_folder: string | null } | undefined;
      if (!row) throw new Error(`Project not found: ${projectId}`);
      if (!row.starting_folder) {
        throw new Error('Cannot enable sandbox: project has no startingFolder set');
      }
    }
    this.sqlite
      .prepare(`UPDATE projects SET sandbox_enabled = ?, updated_at = ? WHERE id = ?`)
      .run(enabled ? 1 : 0, Date.now(), projectId);
  }

  setTrusted(projectId: string, trusted: boolean): void {
    this.sqlite
      .prepare(`UPDATE projects SET sandbox_trusted = ?, updated_at = ? WHERE id = ?`)
      .run(trusted ? 1 : 0, Date.now(), projectId);
  }

  addEntry(
    projectId: string,
    entry: { hostPath: string; sandboxPath: string; mode: 'ro' | 'rw'; tier: 2 | 3 },
    addedBy: string,
  ): AllowlistEntryDTO {
    if (!fs.existsSync(entry.hostPath)) {
      throw new Error(`Path does not exist: ${entry.hostPath}`);
    }
    const realpath = fs.realpathSync(entry.hostPath);

    for (const denied of DENYLIST_PREFIXES) {
      if (realpath === denied || realpath.startsWith(denied + '/')) {
        throw new Error(`Path denied: ${realpath}`);
      }
    }

    const result = this.sqlite
      .prepare(`
        INSERT INTO project_sandbox_allowlist
          (project_id, host_path, sandbox_path, mode, tier, added_by, added_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(projectId, realpath, realpath, entry.mode, entry.tier, addedBy, Date.now());

    return {
      id: result.lastInsertRowid as number,
      hostPath: realpath,
      sandboxPath: realpath,
      mode: entry.mode,
      tier: entry.tier,
    };
  }

  removeEntry(entryId: number): void {
    this.sqlite.prepare(`DELETE FROM project_sandbox_allowlist WHERE id = ?`).run(entryId);
  }

  private static readonly TIER_2_FILES = [
    { rel: '.gitconfig', mode: 'ro' as const, scanForTokens: false },
    { rel: '.bashrc',    mode: 'ro' as const, scanForTokens: false },
    { rel: '.profile',   mode: 'ro' as const, scanForTokens: false },
    { rel: '.zshrc',     mode: 'ro' as const, scanForTokens: false },
    { rel: '.npmrc',     mode: 'ro' as const, scanForTokens: true  },
  ];

  seedTier2Defaults(projectId: string, homeDir: string, addedBy: string): void {
    for (const def of ProjectSandboxService.TIER_2_FILES) {
      const hostPath = path.join(homeDir, def.rel);
      if (!fs.existsSync(hostPath)) continue;
      if (def.scanForTokens && this.containsAuthTokens(hostPath)) continue;

      try {
        this.addEntry(
          projectId,
          { hostPath, sandboxPath: hostPath, mode: def.mode, tier: 2 },
          addedBy,
        );
      } catch (err) {
        if (!(err as Error).message.includes('UNIQUE')) throw err;
      }
    }
  }

  private containsAuthTokens(filePath: string): boolean {
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      return /(_authToken|_password|nodeAuthToken|^\s*_auth\s*=)/im.test(content);
    } catch {
      return false;
    }
  }
}
