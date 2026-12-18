/**
 * Per-project worktree access-rules DTO (client-side mirror of server contracts).
 *
 * Matches the JSON shape returned by the `/api/tanks/:id/worktree-rules`
 * routes declared in `server/src/http/routes/worktreeRules.ts`. Keep in sync
 * with `WorktreeRulesStateDTO` in
 * `server/src/services/ProjectWorktreeRulesService.ts`.
 */

export interface WorktreeRulesStateDTO {
  projectId: string;
  enabled: boolean;
  deniedGlobs: string[];
  /** Deny-glob-matching paths that are tracked in git (masking won't hide history). */
  trackedMatches: string[];
}
