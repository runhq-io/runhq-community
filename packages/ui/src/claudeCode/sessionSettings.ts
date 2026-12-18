/**
 * The composer's three controls, described once for web and native.
 *
 * What is real, verified against claude 2.1.263 (`claude --help` and its
 * stream-json control protocol):
 *   - permission mode: seven modes; changeable live (`set_permission_mode`).
 *   - model: the CLI's own `initialize` answer lists the choices; changeable
 *     live (`set_model`).
 *   - effort: five levels, `--effort` at spawn only — a change means the
 *     session is re-attached with `--resume`. The conversation is kept; the
 *     UI says so rather than implying it flipped in place. The level shown
 *     as current is the one the CLI reports it is running at (its
 *     `get_settings` answer, read by the server after spawn and after each
 *     model change), so a session started without a flag still shows the
 *     CLI's own default; `null` means the model has no effort levels.
 *
 * `bypassPermissions` is a real mode and is offered, but it is never a
 * default, it asks to be confirmed, and it is not remembered across sessions.
 */

export type ClaudePermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'manual' | 'dontAsk' | 'bypassPermissions';
export type ClaudeEffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface PermissionModeOption {
  value: ClaudePermissionMode;
  /** Chip label. */
  label: string;
  /** Chip label at phone width. */
  short: string;
  description: string;
  /** Presented with a warning and a confirmation step. */
  dangerous?: true;
}

/** Order is the menu order: the safe, common modes first; the dangerous one last. */
export const CLAUDE_PERMISSION_MODES: readonly PermissionModeOption[] = [
  { value: 'default', label: 'Ask before acting', short: 'Ask', description: 'Asks before edits and commands.' },
  { value: 'acceptEdits', label: 'Accept edits', short: 'Edits', description: 'Edits files freely; still asks before commands.' },
  { value: 'plan', label: 'Plan only', short: 'Plan', description: 'Reads and plans; changes nothing.' },
  { value: 'auto', label: 'Auto', short: 'Auto', description: 'Decides for itself when to ask.' },
  { value: 'manual', label: 'Manual', short: 'Manual', description: 'Asks before every tool use.' },
  { value: 'dontAsk', label: "Don't ask", short: "Don't ask", description: 'Refuses anything that would need a permission prompt.' },
  { value: 'bypassPermissions', label: 'Bypass permissions', short: 'Bypass', description: 'Runs every command and edit without asking. Only for a workspace you can afford to lose.', dangerous: true },
];

export const CLAUDE_EFFORT_LEVELS: readonly ClaudeEffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export function permissionModeOption(mode: string | null | undefined): PermissionModeOption {
  return CLAUDE_PERMISSION_MODES.find((m) => m.value === mode) ?? CLAUDE_PERMISSION_MODES[0];
}

export function isDangerousPermissionMode(mode: string | null | undefined): boolean {
  return permissionModeOption(mode).dangerous === true;
}

/** One entry of the CLI's `models` list, as `initialize` returns it. */
export interface ClaudeModelOption {
  value: string;
  resolvedModel: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
}

export interface ClaudeSessionSettings {
  model: string | null;
  permissionMode: string | null;
  effort: ClaudeEffortLevel | null;
  models: ClaudeModelOption[];
  /**
   * A newer CLI was installed after this process started: `models` is the new
   * CLI's list, and choosing one restarts the conversation on it (a live
   * `set_model` would ask the old process, which does not know them).
   */
  modelsNeedRestart?: boolean;
}

export const emptyClaudeSettings: ClaudeSessionSettings = { model: null, permissionMode: null, effort: null, models: [] };

/** Strip the API's version/context suffixes: `claude-opus-5[1m]` → `opus-5`. */
function bareModel(model: string): string {
  return model.replace(/\[.*?\]$/, '').replace(/^claude-/, '').replace(/-\d{8}$/, '');
}

/**
 * The model's display name — from the CLI's list when the running model
 * matches one of its entries, else a tidied form of the id. `current` is
 * whatever the session reports (an alias like `sonnet`, or a resolved id like
 * `claude-opus-5[1m]`), so both are matched.
 */
export function modelDisplayName(models: readonly ClaudeModelOption[], current: string | null): string {
  // Nothing reported yet (a session emits nothing until its first turn): the
  // CLI's `default` entry is what will run, so name that rather than a blank.
  if (!current) {
    const fallback = models.find((m) => m.value === 'default');
    return fallback ? fallback.displayName.replace(/\s*\(recommended\)$/i, '') : 'Model';
  }
  const match = models.find((m) => m.value === current || m.resolvedModel === current || bareModel(m.resolvedModel) === bareModel(current));
  if (match) return match.displayName.replace(/\s*\(recommended\)$/i, '');
  const bare = bareModel(current);
  return bare.charAt(0).toUpperCase() + bare.slice(1);
}

/** Whether `current` is the model a list entry names, for the menu's check mark. */
export function isCurrentModel(option: ClaudeModelOption, current: string | null): boolean {
  if (!current) return option.value === 'default';
  return option.value === current || option.resolvedModel === current || bareModel(option.resolvedModel) === bareModel(current);
}

/** A reasoning level as a person reads it — Claude's five, or Codex's (`none` … `ultra`). */
export function effortLabel(effort: string | null): string {
  if (!effort) return 'default effort';
  return effort === 'xhigh' ? 'extra high' : effort;
}
