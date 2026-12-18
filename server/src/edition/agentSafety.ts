/**
 * AgentSafetyPolicy — how an edition confines and gates the agents it runs
 * (its threat model, and a default-deny sandbox).
 *
 * The policy is DATA, chosen by the composition root and handed to the
 * constructors that need it — never read from an edition env var at runtime.
 *
 *   community  RunHQ Community runs agents on someone's own machine: prompt
 *              injection (repo files, issues, web pages) is the threat, so the
 *              defaults deny: every project is confined unless its owner marks
 *              it trusted, coder CLIs only skip their own permission prompts
 *              inside a confirmed sandbox, egress is allowlisted, secrets are
 *              encrypted at rest, and risky actions wait for a person.
 *              (`edition/community/agentSafetyPolicy.ts`)
 *   cloud      RunHQ Cloud runs agents on a disposable per-workspace VM: the
 *              VM is the boundary, so the policy is exactly what the server
 *              did before this contract existed. (`ee/cloudAgentSafetyPolicy.ts`)
 *
 * This file is public (types only, no behaviour).
 */

/** The OS mechanisms a confined process can run under. */
export type SandboxBackendId =
  /** Linux bubblewrap: mount + pid + (optionally) network namespaces. */
  | 'bubblewrap'
  /** macOS Seatbelt (`sandbox-exec` with a generated SBPL profile). */
  | 'seatbelt'
  /**
   * The server itself runs inside a confirmed RunHQ Community container
   * (services/sandbox/containerDetection.ts): the container is the boundary.
   */
  | 'container';

export interface SandboxPolicy {
  /**
   * Which projects run confined.
   *   'unless-trusted'  every project, unless its owner marked it trusted (Community).
   *   'opt-in'          only projects whose owner enabled the Filesystem Sandbox (Cloud today).
   */
  confine: 'unless-trusted' | 'opt-in';
  /**
   * The backends this edition accepts, in order of preference. The first one
   * available on the host is used; when none is, a run that must be confined
   * is refused (fail closed) — never silently run unconfined.
   */
  backends: readonly SandboxBackendId[];
  /**
   * Host paths masked from every confined process on top of the project's
   * own deny globs: credentials in HOME, keychains, browser profiles and the
   * RunHQ data dir. 'standard' = services/sandbox/hostDenyPaths.ts;
   * 'none' = today's behaviour (only what the bwrap layout already hides).
   */
  hostDenyPaths: 'standard' | 'none';
  /**
   * Whether a confined job sees the project's main checkout read-only (its
   * own worktree is the only writable project tree) — 'readonly' — or
   * read-write as today — 'readwrite'.
   */
  projectCheckout: 'readonly' | 'readwrite';
}

export interface CoderPermissionPolicy {
  /**
   * When a coder CLI may skip its own permission prompts
   * (`claude --dangerously-skip-permissions`, codex `danger-full-access` +
   * `--ask-for-approval never`).
   *   'only-when-confined'  only inside a confirmed sandbox; otherwise the CLI
   *                         runs with its prompts, surfaced in the chat's
   *                         approval card (claudeSessions/toolApproval.ts,
   *                         codexSessions/appServer/codexAsks.ts) (Community).
   *   'always'              today's behaviour (Cloud: the VM is the sandbox).
   */
  bypass: 'only-when-confined' | 'always';
}

export interface EgressPolicy {
  /**
   * 'allowlist'  a confined process reaches the network only through the
   *              allowlist proxy (services/prPreview/AllowlistProxy.ts).
   * 'open'       today's behaviour: the network namespace is shared.
   */
  mode: 'allowlist' | 'open';
  /**
   * Hosts every project may reach without asking (package registries, the
   * git host, model endpoints are added from configuration at runtime —
   * services/sandbox/egressAllowlist.ts).
   */
  defaultHosts: readonly string[];
  /** A host off the allowlist: ask a person ('approve') or refuse ('deny'). */
  unknownHost: 'approve' | 'deny';
}

export interface ApprovalGatePolicy {
  /** `git push` to a protected branch (the base branch, release branches) or a force push. */
  gitPushProtected: boolean;
  /** Running one of the project's configured deploy commands, or an agent triggering a deploy. */
  deploy: boolean;
  /** Anything that widens a confined run: trusting a project, disabling its sandbox, binding a host path in. */
  sandboxEscape: boolean;
  /** A confined process reaching a host that is not on the allowlist. */
  newEgressHost: boolean;
}

export interface SecretsPolicy {
  /**
   * 'encrypted'      AES-256-GCM under a key from the OS keychain, a
   *                  passphrase, or a 0600 key file (services/secrets/vault).
   * 'plaintext-env'  today's behaviour: the project folder's `.env` and
   *                  `<dataDir>/.env`.
   */
  atRest: 'encrypted' | 'plaintext-env';
}

export interface AgentSafetyPolicy {
  sandbox: SandboxPolicy;
  coderPermissions: CoderPermissionPolicy;
  egress: EgressPolicy;
  approvals: ApprovalGatePolicy;
  secrets: SecretsPolicy;
}
