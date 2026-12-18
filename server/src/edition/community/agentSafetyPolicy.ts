/**
 * RunHQ Community's agent-safety defaults:
 * agents run on the owner's own machine, so everything defaults to deny.
 * Handed to the shared services by the Community composition root.
 */
import type { AgentSafetyPolicy } from '../agentSafety.js';
import { DEFAULT_EGRESS_HOSTS } from '../../services/sandbox/egressAllowlist.js';

export const COMMUNITY_AGENT_SAFETY_POLICY: AgentSafetyPolicy = Object.freeze({
  sandbox: Object.freeze({
    confine: 'unless-trusted',
    // Strongest first: a per-job namespace sandbox beats "the whole server is
    // in a container", which is still a boundary when nothing else exists.
    backends: Object.freeze(['bubblewrap', 'seatbelt', 'container'] as const),
    hostDenyPaths: 'standard',
    projectCheckout: 'readonly',
  }),
  coderPermissions: Object.freeze({ bypass: 'only-when-confined' }),
  egress: Object.freeze({
    mode: 'allowlist',
    defaultHosts: DEFAULT_EGRESS_HOSTS,
    unknownHost: 'approve',
  }),
  approvals: Object.freeze({
    gitPushProtected: true,
    deploy: true,
    sandboxEscape: true,
    newEgressHost: true,
  }),
  secrets: Object.freeze({ atRest: 'encrypted' }),
}) as AgentSafetyPolicy;
