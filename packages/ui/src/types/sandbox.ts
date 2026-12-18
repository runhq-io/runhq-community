/**
 * Per-project filesystem sandbox DTOs (client-side mirror of server contracts).
 *
 * These match the JSON shapes returned by the `/api/tanks/:id/sandbox*` routes
 * declared in `server/src/http/routes/sandbox.ts`. Keep in sync with
 * `ProjectSandboxStateDTO` / `AllowlistEntryDTO` in
 * `server/src/services/ProjectSandboxService.ts` and `ScanResult` in
 * `server/src/services/SandboxMigrationScanner.ts`.
 */

export interface SandboxAllowlistEntryDTO {
  id: number;
  hostPath: string;
  sandboxPath: string;
  mode: 'ro' | 'rw';
  tier: 2 | 3;
}

export interface SandboxStateDTO {
  projectId: string;
  enabled: boolean;
  trusted: boolean;
  allowlist: SandboxAllowlistEntryDTO[];
  /**
   * Whether the HOST can actually confine (bubblewrap usable). Only present on
   * `getState` — the mutation endpoints don't recompute it.
   *
   * When false, an enabled sandbox does not silently run unconfined any more: the
   * spawn is REFUSED. The UI must say so, because a ticked "Enable sandbox" box on
   * a host that can't confine used to mean zero protection with no signal at all.
   */
  hostCapable?: boolean;
}

export interface SandboxScanSuggestion {
  kind: 'ssh-key-required' | 'docker-detected';
  message: string;
  suggestedEntry?: {
    hostPath: string;
    sandboxPath: string;
    mode: 'ro' | 'rw';
    tier: 3;
  };
}

export interface SandboxScanResultDTO {
  suggestions: SandboxScanSuggestion[];
}
