import type { Database } from 'better-sqlite3';
import { runGitSync } from './git/gitExec.js';
import { globSync } from 'glob';
import * as path from 'node:path';

export const DEFAULT_DENY_GLOBS = ['.env', '.env.*', '**/.env', '**/.env.*'] as const;

const MAX_GLOBS = 100;
const MAX_GLOB_LEN = 256;

export interface WorktreeRulesStateDTO {
  projectId: string;
  enabled: boolean;
  deniedGlobs: string[];
  /** Deny-glob-matching paths that are tracked in git (masking won't hide history). */
  trackedMatches: string[];
}

export class ProjectWorktreeRulesService {
  constructor(private sqlite: Database) {}

  getState(projectId: string): WorktreeRulesStateDTO {
    const row = this.sqlite
      .prepare(
        `SELECT worktree_rules_enabled AS enabled, worktree_rules_denied_globs AS globs, starting_folder AS folder
         FROM projects WHERE id = ?`,
      )
      .get(projectId) as { enabled: number; globs: string; folder: string | null } | undefined;
    if (!row) throw new Error(`Project not found: ${projectId}`);

    const deniedGlobs = this.parseGlobs(row.globs);
    return {
      projectId,
      enabled: row.enabled === 1,
      deniedGlobs,
      trackedMatches: row.folder ? this.trackedMatchesFor(row.folder, deniedGlobs) : [],
    };
  }

  /**
   * Lightweight enabled-check for the spawn hot path (no git subprocess).
   * Defaults to enabled (secure default) when the project row can't be found,
   * so an unknown/missing project never silently disables confinement.
   */
  isEnabled(projectId: string): boolean {
    const row = this.sqlite
      .prepare(`SELECT worktree_rules_enabled AS enabled FROM projects WHERE id = ?`)
      .get(projectId) as { enabled: number } | undefined;
    return row ? row.enabled === 1 : true;
  }

  /**
   * Whether an untrusted job's coder work in this project runs strictly
   * confined: its worktree rules are on. ONE rule for the job's own coder and
   * for the audit of the pull request it opens, so the audit is never held
   * stricter than the work it reviews.
   */
  confinesUntrustedJobs(projectId: string): boolean {
    return this.isEnabled(projectId);
  }

  setEnabled(projectId: string, enabled: boolean): void {
    const info = this.sqlite
      .prepare(`UPDATE projects SET worktree_rules_enabled = ?, updated_at = ? WHERE id = ?`)
      .run(enabled ? 1 : 0, Date.now(), projectId);
    if (info.changes === 0) throw new Error(`Project not found: ${projectId}`);
  }

  setDeniedGlobs(projectId: string, globs: string[]): void {
    const clean = this.validateGlobs(globs);
    const info = this.sqlite
      .prepare(`UPDATE projects SET worktree_rules_denied_globs = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(clean), Date.now(), projectId);
    if (info.changes === 0) throw new Error(`Project not found: ${projectId}`);
  }

  /** Deny paths for a project (used when computing strict masks at spawn). */
  deniedGlobsFor(projectId: string): string[] {
    const row = this.sqlite
      .prepare(`SELECT worktree_rules_denied_globs AS globs FROM projects WHERE id = ?`)
      .get(projectId) as { globs: string } | undefined;
    return row ? this.parseGlobs(row.globs) : [...DEFAULT_DENY_GLOBS];
  }

  private parseGlobs(raw: string | null): string[] {
    if (!raw) return [...DEFAULT_DENY_GLOBS];
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.filter((g) => typeof g === 'string') : [...DEFAULT_DENY_GLOBS];
    } catch {
      return [...DEFAULT_DENY_GLOBS];
    }
  }

  private validateGlobs(globs: string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const g of globs) {
      const t = (g ?? '').trim();
      if (!t) continue;
      if (t.length > MAX_GLOB_LEN) throw new Error(`Glob too long: ${t.slice(0, 40)}…`);
      if (path.isAbsolute(t)) throw new Error(`Deny glob must be project-relative, not absolute: ${t}`);
      if (t.split('/').includes('..')) throw new Error(`Deny glob may not contain ".." : ${t}`);
      if (seen.has(t)) continue;
      seen.add(t);
      out.push(t);
      if (out.length > MAX_GLOBS) throw new Error(`Too many deny globs (max ${MAX_GLOBS})`);
    }
    return out;
  }

  private trackedMatchesFor(folder: string, globs: string[]): string[] {
    // Hardened + run as the tree's owning account when jobs are isolated (never root in a job-writable repo: ls-files
    // reads the index, which can run a planted core.fsmonitor — see gitExec/IsolationPolicy).
    const res = runGitSync(folder, ['ls-files', '-z']);
    if (res.code !== 0) return []; // not a git repo, or git unavailable
    const tracked = new Set(res.stdout.split('\0').filter(Boolean));
    const matched = new Set<string>();
    for (const pattern of globs) {
      let rels: string[] = [];
      try {
        rels = globSync(pattern, { cwd: folder, dot: true, nodir: true, follow: false, ignore: ['**/node_modules/**', '**/.git/**'] });
      } catch { continue; }
      for (const rel of rels) if (tracked.has(rel)) matched.add(rel);
    }
    return [...matched].sort();
  }
}
