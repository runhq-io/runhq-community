/**
 * Everything the shared server needs from an edition's AgentSafetyPolicy,
 * built in one place so the composition root wires a handful of values:
 *
 *   sandboxSpawnOptions  → new SandboxSpawnService(undefined, runtimeToolBinds, sandboxSpawnOptions)
 *   egressNetwork        → createSandboxParamsResolver({ …, egressNetwork })
 *   coderSafety          → ClaudeCodeSessionManager / CodexChatSessionManager config
 *   claudeGateSettings   → ClaudeCodeSessionManager config `coderGateSettings`
 *   coderShellGuard      → TerminalSessionManager config `coderShellGuard`
 *   approvals            → the approval queue (HTTP/WS surface, the unattended deploy gate, the egress proxy)
 *
 * Cloud's policy yields today's behaviour from every one of them (no host
 * masks, no egress proxy, passthrough coder flags, no gates).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentSafetyPolicy } from '../../edition/agentSafety.js';
import type { SandboxSpawnOptions } from '../SandboxSpawnService.js';
import type { NetworkConfinement } from '../sandbox/confinementSpec.js';
import { EgressApprovals } from '../sandbox/EgressApprovals.js';
import { EgressProxy } from '../sandbox/EgressProxy.js';
import { CODER_CLI_HOSTS, gitRemoteUrlsFromConfig, loopbackPortOf, projectEgressAllowlist } from '../sandbox/egressAllowlist.js';
import { hostDenyPaths } from '../sandbox/hostDenyPaths.js';
import { standaloneScript } from '../sandbox/standaloneScripts.js';
import { isWithin } from '../sandbox/hostDenyPaths.js';
import { ApprovalQueue, type PendingApproval } from './approvalGate.js';
import {
  claudeGateSettings,
  coderLaunchSafety,
  protectedBranchesFor,
  type ClaudeSettingsObject,
  type CoderLaunchSafety,
} from './coderLaunchSafety.js';
import { coderShellGuardEnv } from './coderShellGuard.js';

/** The slice of a project the safety wiring reads. */
export interface SafetyProject {
  id: string;
  startingFolder?: string | null;
  baseBranch?: string | null;
  githubRepoOwner?: string | null;
  deployConfig?: { environments?: Array<{ command?: string | null; branch?: string | null }> } | null;
}

export interface AgentSafetyDeps {
  policy: AgentSafetyPolicy;
  dataDir: string;
  /** HOME of the account the server (and the coders) run as. */
  home: string;
  projects: { get(id: string): SafetyProject | null | undefined; list(): readonly SafetyProject[] };
  jobs: { get(jobId: string): { projectId?: string | null } | null | undefined };
  /** Base URLs of model endpoints configured beyond the coder CLIs' own (BYO keys, custom gateways). */
  modelEndpoints?: () => readonly string[];
  /** One project's own model endpoints (its coder gateways): those on this machine's loopback are forwarded into its runs. */
  projectModelEndpoints?: (projectId: string) => readonly string[];
  /** Pushed whenever the pending approvals change (wire to a WS event). */
  onApprovalsChange?: (pending: PendingApproval[]) => void;
  /** The `node` that runs sandbox helpers and the gate hook. Default: this process's. */
  nodePath?: string;
}

export interface AgentSafety {
  policy: AgentSafetyPolicy;
  sandboxSpawnOptions: SandboxSpawnOptions;
  coderSafety: CoderLaunchSafety;
  approvals: ApprovalQueue;
  /** Present when the egress policy is an allowlist; started. */
  egressProxy: EgressProxy | null;
  egressNetwork?: (projectId: string, jobId: string | null) => NetworkConfinement;
  egressApprovals: EgressApprovals | null;
  claudeGateSettings: (ctx: { cwd: string; env?: Record<string, string> }) => ClaudeSettingsObject | null;
  coderShellGuard: (ctx: { jobId: string; projectId: string | null; confined: boolean; cwd: string }) => Record<string, string>;
  close(): Promise<void>;
}

function readGitRemotes(folder: string | null | undefined): string[] {
  if (!folder) return [];
  try {
    return gitRemoteUrlsFromConfig(fs.readFileSync(path.join(folder, '.git', 'config'), 'utf8'));
  } catch {
    return [];
  }
}

export async function createAgentSafety(deps: AgentSafetyDeps): Promise<AgentSafety> {
  const { policy } = deps;
  const nodePath = fs.realpathSync(deps.nodePath ?? process.execPath);
  const coderSafety = coderLaunchSafety(policy.coderPermissions, policy.approvals);
  const approvals = new ApprovalQueue({ onChange: deps.onApprovalsChange });

  const sandboxSpawnOptions: SandboxSpawnOptions = {
    backends: policy.sandbox.backends,
    hostDenyPaths: policy.sandbox.hostDenyPaths === 'standard' ? hostDenyPaths({ home: deps.home, dataDir: deps.dataDir }) : [],
    projectCheckout: policy.sandbox.projectCheckout,
    nodePath,
  };

  const projectOf = (projectId: string | null | undefined): SafetyProject | null =>
    projectId ? deps.projects.get(projectId) ?? null : null;

  let egressProxy: EgressProxy | null = null;
  let egressApprovals: EgressApprovals | null = null;
  if (policy.egress.mode === 'allowlist') {
    egressApprovals = new EgressApprovals(path.join(deps.dataDir, 'egress'));
    const store = egressApprovals;
    egressProxy = new EgressProxy({
      policy: policy.egress,
      socketDir: path.join(deps.dataDir, 'egress'),
      allowlistFor: (projectId) => {
        const project = projectOf(projectId);
        return projectEgressAllowlist({
          defaultHosts: policy.egress.defaultHosts,
          gitRemotes: [...readGitRemotes(project?.startingFolder), ...(project?.githubRepoOwner ? ['https://github.com/'] : [])],
          modelEndpoints: [...Object.values(CODER_CLI_HOSTS).flat().map((h) => `https://${h}`), ...(deps.modelEndpoints?.() ?? [])],
          approvedHosts: store.list(projectId),
        });
      },
      loopbackPortsFor: (projectId) => [...new Set((deps.projectModelEndpoints?.(projectId) ?? [])
        .map(loopbackPortOf).filter((port): port is number => port !== null))],
      approveHostForProject: (projectId, host) => store.add(projectId, host),
      approvals: policy.approvals.newEgressHost ? approvals : undefined,
    });
    await egressProxy.start();
  }

  const projectForCwd = (cwd: string, env?: Record<string, string>): SafetyProject | null => {
    const jobId = env?.RUNHQ_JOB_ID;
    if (jobId) {
      const project = projectOf(deps.jobs.get(jobId)?.projectId);
      if (project) return project;
    }
    // The deepest project folder holding the cwd.
    let best: SafetyProject | null = null;
    for (const p of deps.projects.list()) {
      if (p.startingFolder && isWithin(p.startingFolder, cwd) && (!best || p.startingFolder.length > (best.startingFolder ?? '').length)) best = p;
    }
    return best;
  };

  const hook = coderSafety.gatesCoderTools ? { nodePath, scriptPath: standaloneScript('claudeGateHook') } : null;
  if (hook && sandboxSpawnOptions.hostDenyPaths?.some((d) => isWithin(d, hook.scriptPath))) {
    // The hook must be readable inside the sandbox; a server installed inside
    // its own data dir would hide it. Refuse to start rather than ship gates
    // that silently fail open.
    throw new Error(`createAgentSafety: the gate hook ${hook.scriptPath} is inside a denied path; install the server outside its data dir`);
  }
  if (hook) sandboxSpawnOptions.helperFiles = [hook.scriptPath];
  const gateFor = (project: SafetyProject | null): ClaudeSettingsObject | null => {
    if (!hook) return null;
    const envs = project?.deployConfig?.environments ?? [];
    return claudeGateSettings(
      {
        protectedBranches: policy.approvals.gitPushProtected
          ? [...new Set([...protectedBranchesFor(project?.baseBranch), ...envs.map((e) => e.branch).filter((b): b is string => !!b)])]
          : [],
        deployCommands: policy.approvals.deploy ? envs.map((e) => e.command ?? '').filter((c) => c.trim()) : [],
      },
      hook,
    );
  };

  return {
    policy,
    sandboxSpawnOptions,
    coderSafety,
    approvals,
    egressProxy,
    egressNetwork: egressProxy ? (projectId, jobId) => egressProxy!.networkFor(projectId, jobId) : undefined,
    egressApprovals,
    claudeGateSettings: ({ cwd, env }) => gateFor(projectForCwd(cwd, env)),
    coderShellGuard: ({ jobId, projectId, confined }) =>
      coderShellGuardEnv({
        safety: coderSafety,
        confined,
        gateSettings: gateFor(projectOf(projectId ?? deps.jobs.get(jobId)?.projectId)),
      }),
    close: async () => {
      await egressProxy?.close();
    },
  };
}
