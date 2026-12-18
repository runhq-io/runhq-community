/**
 * How a coder CLI may be launched, given the edition's policy and whether the
 * process runs inside a confirmed sandbox.
 *
 * The invariant (Community, CoderPermissionPolicy.bypass = 'only-when-confined'):
 * `claude --dangerously-skip-permissions` / `--permission-mode bypassPermissions`
 * / `--allow-dangerously-skip-permissions`, and codex `danger-full-access` /
 * `--ask-for-approval never`, are NEVER passed to a process that is not inside
 * a confirmed sandbox. Unconfined, the CLI keeps its own permission prompts:
 *   - claude starts in `default` mode; its asks reach the chat's approval card
 *     through `--permission-prompt-tool stdio` (claudeSessions/toolApproval.ts);
 *   - codex runs in its own `workspace-write` sandbox with `on-request`
 *     approvals, whose asks reach the chat (codexSessions/appServer/codexAsks.ts).
 *
 * Enforced at every place RunHQ starts a coder:
 *   - the chat's stream-json claude (ClaudeCodeSessionManager.buildArgs);
 *   - the chat's codex app-server (CodexChatSessionManager.createSession / setSandbox);
 *   - a job's terminal, whose commands are shell text RunHQ (or a person)
 *     wrote into graphs: a bash function guard in the PTY's environment
 *     rewrites the flags at exec time (coderShellGuard.ts).
 *
 * Cloud ('always') passes everything through unchanged.
 */
import type { ApprovalGatePolicy, CoderPermissionPolicy } from '../../edition/agentSafety.js';
import type { CodexApprovalPolicy, CodexSandboxPolicyMode } from '../codexSessions/appServer/protocol.js';

export type CodexSandbox = CodexSandboxPolicyMode;
export type CodexApproval = CodexApprovalPolicy;

/** What the approval-gate hook needs to know about the project a coder works in. */
export interface CoderGateContext {
  /** Branch globs a push to which needs approval (the base branch, release branches). */
  protectedBranches: string[];
  /** The project's configured deploy commands. */
  deployCommands: string[];
}

export interface CoderLaunchSafety {
  /** The permission mode a claude launch may start in. */
  claudePermissionMode(requested: string | undefined, confined: boolean): string | undefined;
  /** Whether the launch may carry `--allow-dangerously-skip-permissions` (a live switch to bypass). */
  claudeBypassSwitchable(requested: boolean, confined: boolean): boolean;
  /** Whether a running session may be switched to bypassPermissions (claude) / danger-full-access (codex). */
  claudeMayEnterBypass(confined: boolean): boolean;
  /** The codex sandbox + approval policy a launch may use. */
  codex(requested: { sandbox: CodexSandbox; approvalPolicy: CodexApproval }, confined: boolean): { sandbox: CodexSandbox; approvalPolicy: CodexApproval };
  /** Whether approval gates apply to coder tool calls (git push to protected branches, deploy commands). */
  readonly gatesCoderTools: boolean;
  /**
   * The `--settings` JSON for a claude launch: the gate hook (when given) and,
   * when bypass is not allowed, the CLI's own `disableBypassPermissionsMode`
   * — so even a bypass flag that reached the CLI some other way, or a
   * `defaultMode` in the owner's settings, cannot put it in bypass (verified
   * against claude 2.1.348: `--dangerously-skip-permissions` then starts in
   * `default`). Null when there is nothing to add.
   */
  claudeSettings(confined: boolean, gateSettings: ClaudeSettingsObject | null): string | null;
}

export type ClaudeSettingsObject = Record<string, unknown>;

export const CLAUDE_BYPASS_MODE = 'bypassPermissions';

export function coderLaunchSafety(policy: CoderPermissionPolicy, approvals: ApprovalGatePolicy): CoderLaunchSafety {
  const bypassAllowed = (confined: boolean) => policy.bypass === 'always' || confined;
  return {
    claudePermissionMode(requested, confined) {
      if (requested === CLAUDE_BYPASS_MODE && !bypassAllowed(confined)) return 'default';
      return requested;
    },
    claudeBypassSwitchable(requested, confined) {
      return requested && bypassAllowed(confined);
    },
    claudeMayEnterBypass(confined) {
      return bypassAllowed(confined);
    },
    codex(requested, confined) {
      if (bypassAllowed(confined)) return requested;
      return {
        sandbox: requested.sandbox === 'danger-full-access' ? 'workspace-write' : requested.sandbox,
        approvalPolicy: requested.approvalPolicy === 'never' ? 'on-request' : requested.approvalPolicy,
      };
    },
    gatesCoderTools: approvals.gitPushProtected || approvals.deploy,
    claudeSettings(confined, gateSettings) {
      const settings: ClaudeSettingsObject = { ...(gateSettings ?? {}) };
      if (!bypassAllowed(confined)) settings.permissions = { disableBypassPermissionsMode: 'disable' };
      return Object.keys(settings).length ? JSON.stringify(settings) : null;
    },
  };
}

/** Today's behaviour: everything passes through. The default where no policy is wired (Cloud). */
export const PASSTHROUGH_CODER_LAUNCH_SAFETY: CoderLaunchSafety = coderLaunchSafety(
  { bypass: 'always' },
  { gitPushProtected: false, deploy: false, sandboxEscape: false, newEgressHost: false },
);

/**
 * The claude settings that install the approval-gate hook
 * (standalone/claudeGateHook.mts), or null when there is nothing to gate.
 * The hook command runs through the CLI's shell; every value in it is
 * single-quoted or base64url, so nothing in it is expanded.
 */
export function claudeGateSettings(ctx: CoderGateContext, hook: { nodePath: string; scriptPath: string }): ClaudeSettingsObject | null {
  if (!ctx.protectedBranches.length && !ctx.deployCommands.length) return null;
  const config = Buffer.from(JSON.stringify(ctx)).toString('base64url');
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: `${q(hook.nodePath)} ${q(hook.scriptPath)} ${config}`, timeout: 30 }],
        },
      ],
    },
  };
}

/** Branches every project protects: its base branch plus the conventional release branches. */
export function protectedBranchesFor(baseBranch: string | null | undefined): string[] {
  const out = new Set<string>(['main', 'master', 'release/**', 'production']);
  if (baseBranch) out.add(baseBranch.replace(/^refs\/heads\//, ''));
  return [...out];
}
