/**
 * Codex's own settings vocabulary — the Formatted view's two chips for a
 * Codex conversation, described once for server validation and both clients.
 *
 * Verified against codex-cli 0.155:
 *   - sandbox: `--sandbox read-only | workspace-write | danger-full-access`
 *     (`-c sandbox_mode=…` on a resume). Codex's counterpart of Claude's
 *     permission mode: what the coder may touch. `exec` never asks, so the
 *     sandbox IS the whole permission story.
 *   - effort: `-c model_reasoning_effort=…`; the API accepts none, minimal,
 *     low, medium, high, xhigh and max (its own error lists them), and the
 *     model catalog adds `ultra` for some models. Which levels a model takes
 *     comes from the catalog, per model.
 *   - model: `-m <slug>`; the CLI keeps the account's catalog in
 *     `~/.codex/models_cache.json` (slug, display name, description, effort
 *     levels) — the server reads that, the way Claude's `initialize` answer
 *     is read, rather than a list typed into the client.
 *
 * Every turn is a fresh `codex exec`, so all three change LIVE: a change
 * applies from the next message, with no restart and no re-attach.
 */

export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type CodexEffortLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export interface CodexSandboxOption {
  value: CodexSandboxMode;
  /** Chip label. */
  label: string;
  /** Chip label at phone width. */
  short: string;
  description: string;
  /** Presented with a warning and a confirmation step. */
  dangerous?: true;
}

/** Order is the menu order: the safe modes first; the dangerous one last. */
export const CODEX_SANDBOX_MODES: readonly CodexSandboxOption[] = [
  { value: 'read-only', label: 'Read only', short: 'Read', description: 'Reads and answers; cannot edit files or run commands that change anything.' },
  { value: 'workspace-write', label: 'Workspace write', short: 'Workspace', description: 'Edits files in the workspace; no network, nothing outside it.' },
  { value: 'danger-full-access', label: 'Full access', short: 'Full', description: 'Runs every command and edit without a sandbox. Only for a workspace you can afford to lose.', dangerous: true },
];

export const CODEX_EFFORT_LEVELS: readonly CodexEffortLevel[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function isCodexSandboxMode(value: unknown): value is CodexSandboxMode {
  return typeof value === 'string' && CODEX_SANDBOX_MODES.some((m) => m.value === value);
}

export function isCodexEffortLevel(value: unknown): value is CodexEffortLevel {
  return typeof value === 'string' && (CODEX_EFFORT_LEVELS as readonly string[]).includes(value);
}

export function codexSandboxOption(mode: string | null | undefined): CodexSandboxOption {
  return CODEX_SANDBOX_MODES.find((m) => m.value === mode) ?? CODEX_SANDBOX_MODES[2];
}
