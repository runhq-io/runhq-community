/**
 * Which confinement a project's / job's processes run under — the single
 * resolver the terminals (TerminalSessionManager), the coder chats
 * (coderSandbox.ts) and the confined file tools (SandboxedFileOps) share.
 *
 * Formerly inlined in server.ts as `getSandboxParams`; extracted so the
 * edition's SandboxPolicy decides the default posture:
 *
 *   'opt-in'          (Cloud) a project is confined only when its owner turned
 *                     the Filesystem Sandbox on and did not mark it trusted —
 *                     exactly the previous behaviour.
 *   'unless-trusted'  (Community) every project is confined unless its owner
 *                     marked it trusted; the per-project "enabled" flag can't
 *                     turn confinement off (it reads as enabled).
 *
 * Untrusted (widget-origin) jobs keep their strict, fail-closed treatment in
 * both editions. The network of a confined run comes from the EgressPolicy:
 * 'allowlist' routes it through the egress proxy (EgressProxy.ts).
 */
import type { EgressPolicy, SandboxPolicy } from '../../edition/agentSafety.js';
import type { ProjectSandboxState } from '../SandboxSpawnService.js';
import type { NetworkConfinement } from './confinementSpec.js';

export interface SandboxParams {
  state: ProjectSandboxState;
  worktreePath?: string;
}

export type SandboxParamsResolver = (
  projectId: string | null | undefined,
  jobId: string | null | undefined,
) => SandboxParams | null;

export interface SandboxParamsResolverDeps {
  sandboxPolicy: Pick<SandboxPolicy, 'confine'>;
  egressPolicy: Pick<EgressPolicy, 'mode'>;
  jobService: { get(jobId: string): { projectId?: string | null; untrusted?: boolean | null; gitWorktreePath?: string | null } | null | undefined };
  projectService: { get(projectId: string): { startingFolder?: string | null } | null | undefined };
  projectSandboxService: {
    getState(projectId: string): { enabled: boolean; trusted: boolean; allowlist: ProjectSandboxState['allowlist'] };
  };
  projectWorktreeRulesService: {
    confinesUntrustedJobs(projectId: string): boolean;
    deniedGlobsFor(projectId: string): string[];
  };
  /** The egress proxy's confinement for a run (EgressProxy.networkFor). Required when egressPolicy.mode is 'allowlist'. */
  egressNetwork?: (projectId: string, jobId: string | null) => NetworkConfinement;
  log?: Pick<Console, 'error'>;
}

export function createSandboxParamsResolver(deps: SandboxParamsResolverDeps): SandboxParamsResolver {
  if (deps.egressPolicy.mode === 'allowlist' && !deps.egressNetwork) {
    throw new Error('createSandboxParamsResolver: the egress policy is an allowlist, but no egress proxy was given');
  }
  const log = deps.log ?? console;
  const failClosed = (projectId: string, worktreePath?: string): SandboxParams => ({
    state: { projectId, enabled: false, trusted: false, projectFolder: '', allowlist: [], strict: true, deniedGlobs: [] },
    worktreePath,
  });
  const networkFor = (projectId: string, jobId: string | null): NetworkConfinement | undefined =>
    deps.egressPolicy.mode === 'allowlist' ? deps.egressNetwork!(projectId, jobId) : undefined;

  return (projectId, jobId) => {
    // Resolve these up front (outside the try) so the catch block can still
    // fail CLOSED for untrusted jobs even if a later lookup throws.
    const job = jobId ? deps.jobService.get(jobId) : null;
    const resolvedProjectId = projectId ?? job?.projectId ?? undefined;
    const untrusted = !!job?.untrusted;

    if (!resolvedProjectId) {
      // Trusted job with no resolvable project → nothing to confine it to
      // (spawn unwrapped, unchanged). An UNTRUSTED job with no project can't
      // be confined to anything and must fail CLOSED (backfillUntrustedJobs
      // can flip `untrusted=1` on a widget-origin todo without a projectId).
      if (!untrusted) return null;
      return failClosed('(unresolved)', job?.gitWorktreePath ?? undefined);
    }

    try {
      const project = deps.projectService.get(resolvedProjectId);
      const strict = untrusted && deps.projectWorktreeRulesService.confinesUntrustedJobs(resolvedProjectId);
      const dto = deps.projectSandboxService.getState(resolvedProjectId);
      // Community: every untrusted project is confined, whatever the stored
      // "enabled" flag says. Cloud: the flag as stored.
      const enabled = deps.sandboxPolicy.confine === 'unless-trusted' ? true : dto.enabled;
      const confined = strict || (enabled && !dto.trusted);

      if (!project?.startingFolder) {
        // No folder = no bind-mount target. A strict run must fail CLOSED
        // (empty projectFolder → wrapCommand refuses); so must a Community
        // project that has to be confined. Anything else runs unwrapped — as
        // a Cloud project always did here, whatever its stored flag.
        const mustConfine = strict || (deps.sandboxPolicy.confine === 'unless-trusted' && !dto.trusted);
        if (!mustConfine) return null;
        return {
          state: {
            projectId: resolvedProjectId,
            enabled,
            trusted: dto.trusted,
            projectFolder: '',
            // Strict (untrusted) runs never inherit the trusted-mode
            // convenience allowlist — a user-configured entry could point at
            // an ancestor directory, a sibling project, or a credential file.
            allowlist: strict ? [] : dto.allowlist,
            strict,
            deniedGlobs: strict ? deps.projectWorktreeRulesService.deniedGlobsFor(resolvedProjectId) : undefined,
          },
          worktreePath: job?.gitWorktreePath ?? undefined,
        };
      }

      const state: ProjectSandboxState = {
        projectId: resolvedProjectId,
        enabled,
        trusted: dto.trusted,
        projectFolder: project.startingFolder,
        allowlist: strict ? [] : dto.allowlist,
        strict,
        deniedGlobs: strict ? deps.projectWorktreeRulesService.deniedGlobsFor(resolvedProjectId) : undefined,
      };
      if (confined) {
        const network = networkFor(resolvedProjectId, jobId ?? null);
        if (network) state.network = network;
      }
      return { state, worktreePath: job?.gitWorktreePath ?? undefined };
    } catch (err) {
      log.error('[sandboxParams] resolving sandbox params failed:', err);
      // Fail CLOSED: any error resolving params for an untrusted job, or for
      // any project in an edition that confines by default, must not fall
      // through to an unconfined spawn.
      if (untrusted || deps.sandboxPolicy.confine === 'unless-trusted') return failClosed(resolvedProjectId, undefined);
      return null;
    }
  };
}
