/**
 * Test helpers for the agent-safety pieces, shared by the edition-neutral
 * tests here and the cloud policy's own tests under `ee/` — so neither
 * edition's tests import the other's policy.
 */
import type { SandboxParamsResolverDeps } from '../sandbox/sandboxParamsResolver.js';

/** Resolver deps for one project `p1` / job `j1`; the edition's sandbox policy is required, egress defaults to open. */
export function resolverDeps(over: Partial<SandboxParamsResolverDeps> & Pick<SandboxParamsResolverDeps, 'sandboxPolicy'> & { flags?: { enabled: boolean; trusted: boolean }; folder?: string | null; untrusted?: boolean }): SandboxParamsResolverDeps {
  const flags = over.flags ?? { enabled: false, trusted: false };
  return {
    sandboxPolicy: over.sandboxPolicy,
    egressPolicy: over.egressPolicy ?? { mode: 'open' },
    jobService: { get: () => ({ projectId: 'p1', untrusted: over.untrusted ?? false, gitWorktreePath: '/wt' }) },
    projectService: { get: () => ({ startingFolder: over.folder === undefined ? '/proj' : over.folder }) },
    projectSandboxService: { getState: () => ({ ...flags, allowlist: [{ hostPath: '/x', sandboxPath: '/x', mode: 'ro', tier: 3 }] }) },
    projectWorktreeRulesService: { confinesUntrustedJobs: () => true, deniedGlobsFor: () => ['.env'] },
    egressNetwork: over.egressNetwork,
    log: { error: () => {} },
  };
}
export const confined = (s: { state: { strict?: boolean; enabled: boolean; trusted: boolean } } | null) =>
  !!s && (!!s.state.strict || (s.state.enabled && !s.state.trusted));
