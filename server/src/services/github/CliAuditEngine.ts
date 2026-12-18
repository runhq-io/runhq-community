/**
 * The CLI audit engine: the review runs through the coder CLI, headlessly.
 *
 * Chosen per server in Server Settings, fleet-wide via
 * `RUNHQ_AUDIT_ENGINE=claude|codex`, or by the default 'auto' engine whenever
 * the workspace is signed in to Claude Code.
 *
 * Same prompt, same result schema, same sanitizer as `ApiAuditEngine` — the only
 * thing that changes is who pays. The CLI authenticates with the workspace's own
 * claude/codex session, the same subscription the FIX step has always used, so a
 * project can leave auto-audit on without every job completion spending AI
 * credits.
 *
 * ── Why the model gets the diff and nothing else ─────────────────────────────
 *
 * A terminal coder could, in principle, read the repository while it reviews —
 * that is the thing a CLI agent can do that an API call cannot. It is
 * deliberately NOT done here, and the reason is correctness, not cost:
 *
 * The audit is a function of a PULL REQUEST, i.e. of a commit on GitHub. The
 * project folder on disk is a different thing — it sits on whatever branch the
 * workspace last checked out, which is frequently NOT the PR's head, and may
 * carry uncommitted work that is in no commit at all. A reviewer reading that
 * tree would be reading code the PR does not contain, and would report issues
 * against lines the diff never touched. Anchoring findings to `file:line` on the
 * new side of the diff (which `anchorAuditIssues` then renders inline) only
 * means anything if the diff is the sole source.
 *
 * So the tool loop stays off (both runners disable it) and the diff is passed in
 * the prompt, exactly as the API engine passed it. Repo-grounded review is a
 * genuinely better audit and worth building — but it needs the PR's head checked
 * out to review against, which is a separate piece of work, not a side effect of
 * changing who bills the call.
 *
 * ── Why the run is visible ───────────────────────────────────────────────────
 *
 * When a `terminal` host is wired (it is, in the real server), the CLI runs in a
 * real PTY session instead of an invisible `spawn`, and its id is reported
 * through `AuditRunInput.onTerminalSession` as soon as the session exists. That
 * is what makes an in-progress "Auditing…" badge a link into the review as it
 * happens — a terminal audit is something a user can watch, an API audit is not,
 * and the UI distinguishes them by whether a session was reported. See
 * `terminalCoderRun.ts` for how the answer is kept out of the terminal's bytes.
 */

import * as fs from 'node:fs';
import {
  AUDIT_CLI_SCHEMA,
  AUDIT_SYSTEM_PROMPT,
  buildAuditUserPrompt,
  sanitizeAuditFindings,
  type AuditEngine,
  type AuditFindings,
  type AuditRunInput,
} from './auditEngine.js';
import {
  DEFAULT_HEADLESS_TIMEOUT_MS,
  HeadlessCoderError,
  runHeadlessCoder,
  type CoderKind,
  type HeadlessCoderRun,
} from '../headlessCoder.js';
import {
  runCoderInTerminal,
  type TerminalCoderHost,
  type TerminalCoderRun,
} from '../terminalCoderRun.js';
import type { CallSource } from '../coderUsageAttribution.js';

/**
 * Channel a PR audit's terminal session is filed under.
 *
 * Project-scoped rather than PR- or audit-scoped so concurrent audits in one
 * project share a channel (they are still separate sessions), and so the id is
 * derivable by anything that knows the project — the same synthetic-agent
 * convention `preview-setup:<projectId>` already uses for server-owned
 * sessions that belong to no chat channel.
 */
export function auditTerminalAgentId(projectId: string): string {
  return `pr-audit:${projectId}`;
}

/**
 * Pinned rather than left to the CLI's default, for parity and cost: an audit
 * reads a diff and fills in a schema, so the default should be a capable review
 * model rather than whatever expensive model a workspace has selected for live
 * coding. The same model the API engine uses (`API_AUDIT_MODEL`), so 'auto'
 * gives the same review whichever way it goes. Overridable globally via
 * RUNHQ_AUDIT_CLI_MODEL or per server in Server Settings.
 */
export const DEFAULT_CLAUDE_CLI_AUDIT_MODEL = 'claude-sonnet-5-5';
export const DEFAULT_CODEX_CLI_AUDIT_MODEL = 'gpt-5.5';

function defaultCliAuditModel(kind: CoderKind): string {
  return kind === 'codex' ? DEFAULT_CODEX_CLI_AUDIT_MODEL : DEFAULT_CLAUDE_CLI_AUDIT_MODEL;
}

function describeCliAuditRun(kind: CoderKind, model: string | null | undefined, effort: string | null | undefined): string {
  const parts = [`${kind}-cli`];
  if (model) parts.push(model);
  if (effort) parts.push(`effort=${effort}`);
  return parts.join(':');
}

export interface CliAuditEngineDeps {
  /** Which coder CLI to drive. */
  kind: CoderKind;
  /** Model alias/id for the CLI. Defaults per CLI; null/'' leaves the CLI's own default. */
  model?: string | null;
  /** Thinking/reasoning effort for this audit. null/'' leaves the CLI/model default. */
  effort?: string | null;
  /**
   * Where to run the CLI. The review never reads this directory (the tool loop
   * is off) — it only has to exist, because a process needs a cwd and both CLIs
   * resolve their config relative to one. The project's folder is the natural
   * choice so any project-scoped CLI config still applies. Returning null — or a
   * path that is gone — falls back to the server's own cwd rather than failing
   * the audit (see `cwdFor`).
   */
  resolveCwd: (projectId: string) => string | null;
  timeoutMs?: number;
  /**
   * The workspace's terminal session manager. When wired, the review runs in a
   * real PTY the user can open and watch (see `terminalCoderRun.ts`) instead of
   * an invisible `spawn`, and the session is reported back through
   * `AuditRunInput.onTerminalSession`.
   *
   * Optional so the engine still works anywhere terminals aren't available —
   * the fallback is the original headless run, with the only visible difference
   * being that the badge offers nothing to click.
   */
  terminal?: TerminalCoderHost;
  /** Seam for tests — the real one spawns a CLI process. */
  run?: (run: HeadlessCoderRun) => Promise<Record<string, unknown>>;
  /** Seam for tests — the real one drives a PTY session. */
  runInTerminal?: (run: TerminalCoderRun, host: TerminalCoderHost) => Promise<Record<string, unknown>>;
  /**
   * Review a pull request that must be confined (`AuditRunInput.confined`) so:
   * `runConfinedCoder` — a fresh empty directory, the strict sandbox,
   * no tools, none of the account's MCP servers, settings or codex config.
   * The plain run is not that: it runs in the project folder as the account
   * (its MCP servers and settings load; codex's read-only sandbox still runs
   * shell commands), which is no place for a prompt carrying a patch a model
   * wrote. Absent — this workspace cannot sandbox — such an audit is refused.
   */
  runConfined?: (run: { kind: CoderKind; callSource: CallSource; prompt: string; schema: Record<string, unknown>; model?: string; effort?: string; timeoutMs: number }) => Promise<Record<string, unknown>>;
}

export class CliAuditEngine implements AuditEngine {
  readonly model: string;

  constructor(private deps: CliAuditEngineDeps) {
    const modelArg = deps.model === undefined ? defaultCliAuditModel(deps.kind) : deps.model;
    // Recorded on the audit row, so a stored verdict says which engine and which
    // model/effort produced it — 'claude-cli:claude-sonnet-5-5' is not
    // 'claude-sonnet-5-5', and a reader of audit history should not have to
    // guess which one they are seeing.
    this.model = describeCliAuditRun(deps.kind, modelArg, deps.effort);
  }

  private get runner() {
    return this.deps.run ?? runHeadlessCoder;
  }

  private get terminalRunner() {
    return this.deps.runInTerminal ?? runCoderInTerminal;
  }

  /**
   * A usable working directory for the CLI process. The project's folder is only
   * a preference — the review reads the diff from its prompt, not the tree — so a
   * project whose `startingFolder` is unset or no longer on disk must still be
   * auditable. Spawning into a missing cwd fails with a bare ENOENT that reads as
   * "could not run claude", blaming the CLI for a stale path; checking here keeps
   * a deleted folder from turning into a mystery audit failure.
   */
  private cwdFor(projectId: string): string {
    const folder = this.deps.resolveCwd(projectId);
    if (!folder) return process.cwd();
    try {
      if (fs.statSync(folder).isDirectory()) return folder;
    } catch { /* gone, or unreadable — fall through */ }
    return process.cwd();
  }

  assertAvailable(): void {
    // The CLI's own presence is not probed here: it is installed in the workspace
    // image alongside the coder that the fix step already depends on, and a probe
    // per audit would cost a process spawn. A missing/logged-out CLI surfaces as
    // a HeadlessCoderError from run(), which PrAuditService stores as a failed
    // audit with the CLI's own message — a better diagnostic than a guess here.
  }

  async run({ projectId, pr, patch, onTerminalSession, confined }: AuditRunInput): Promise<AuditFindings> {
    const modelArg = this.deps.model === undefined ? defaultCliAuditModel(this.deps.kind) : this.deps.model;
    // The CLI has no separate system-prompt channel, so the reviewer's brief and
    // the review request travel as one message. The wording is shared with the
    // API engine so a verdict means the same thing on either path.
    const prompt = `${AUDIT_SYSTEM_PROMPT}\n\n${buildAuditUserPrompt(pr, patch)}`;
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_HEADLESS_TIMEOUT_MS;

    // An untrusted patch is reviewed confined or not at all — and not in the
    // watchable terminal, which is the account's own shell in the project.
    if (confined) {
      if (!this.deps.runConfined) {
        throw new HeadlessCoderError('This workspace cannot sandbox a coder, so it will not audit an untrusted pull request with one');
      }
      return sanitizeAuditFindings(await this.deps.runConfined({
        kind: this.deps.kind,
        callSource: 'pr_audit',
        prompt,
        schema: AUDIT_CLI_SCHEMA as Record<string, unknown>,
        ...(modelArg ? { model: modelArg } : {}),
        ...(this.deps.effort ? { effort: this.deps.effort } : {}),
        timeoutMs,
      }));
    }

    const cwd = this.cwdFor(projectId);

    // Same prompt, same schema, same sanitizer either way — the terminal path
    // changes only whether a human can watch the review happen.
    const raw = this.deps.terminal
      ? await this.terminalRunner({
          kind: this.deps.kind,
          prompt,
          schema: AUDIT_CLI_SCHEMA,
          cwd,
          model: modelArg || undefined,
          effort: this.deps.effort || undefined,
          timeoutMs,
          agentId: auditTerminalAgentId(projectId),
          label: `PR audit #${pr.number}`,
          source: 'pr-audit',
          callSource: 'pr_audit',
          onSession: onTerminalSession
            ? (sessionId) => onTerminalSession({ sessionId, agentId: auditTerminalAgentId(projectId) })
            : undefined,
        }, this.deps.terminal)
      : await this.runner({
          kind: this.deps.kind,
          callSource: 'pr_audit',
          prompt,
          schema: AUDIT_CLI_SCHEMA,
          cwd,
          model: modelArg || undefined,
          effort: this.deps.effort || undefined,
          timeoutMs,
        });
    return sanitizeAuditFindings(raw);
  }
}
