/**
 * The exec-time guard for coders started from a job's TERMINAL.
 *
 * A job's terminal runs shell text: the built-in coder graphs RunHQ generates
 * (workflow/templates.ts, `claude … --dangerously-skip-permissions`, codex
 * `--sandbox danger-full-access --ask-for-approval never`), graphs a person
 * edited, a resume command. Whatever the text says, under Community's policy
 * an UNCONFINED terminal must never start a coder that skips its own
 * permission prompts, and every coder must carry the approval-gate hook.
 *
 * The guard is a pair of bash functions exported through the terminal's
 * environment (`BASH_FUNC_claude%%`, `BASH_FUNC_codex%%` — how bash imports
 * exported functions at startup), so a `claude …`/`codex …` word typed or
 * written into the shell runs the function, which rewrites the arguments and
 * execs the real binary with `command`:
 *   claude  drops --dangerously-skip-permissions / --allow-dangerously-skip-permissions,
 *           maps --permission-mode bypassPermissions to default, and adds
 *           --settings carrying the gate hook and disableBypassPermissionsMode
 *           (the CLI's own refusal of bypass, as a second line).
 *   codex   drops --dangerously-bypass-approvals-and-sandbox / --yolo, maps
 *           --sandbox danger-full-access to workspace-write and
 *           --ask-for-approval never to on-request.
 * Confined terminals keep the bypass flags (the sandbox is the boundary) and
 * get only the gate hook.
 *
 * Limits, by construction: bash only (the job terminal's shell — zsh/fish
 * don't import exported functions), and an absolute path (`/usr/bin/claude`)
 * skips a function. The chat coders — the default for jobs — are enforced in
 * their managers (coderLaunchSafety.ts), not here.
 */
import type { CoderLaunchSafety, ClaudeSettingsObject } from './coderLaunchSafety.js';

/** Single-quote for bash. */
function q(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface ShellGuardInput {
  safety: CoderLaunchSafety;
  /** The terminal's process runs inside a confirmed sandbox. */
  confined: boolean;
  /** The approval-gate hook settings for this job's project, or null. */
  gateSettings: ClaudeSettingsObject | null;
}

/** The environment entries that install the guard, or {} when there is nothing to enforce. */
export function coderShellGuardEnv(input: ShellGuardInput): Record<string, string> {
  const stripBypass = !input.safety.claudeMayEnterBypass(input.confined);
  const settings = input.safety.claudeSettings(input.confined, input.gateSettings);
  if (!stripBypass && !settings) return {};

  const claudeBody = [
    'local -a __a=()',
    'local __x',
    'for __x in "$@"; do',
    ...(stripBypass
      ? [
          '  case "$__x" in',
          '    --dangerously-skip-permissions|--allow-dangerously-skip-permissions) continue ;;',
          '    --permission-mode=bypassPermissions) __a+=(--permission-mode=default); continue ;;',
          '  esac',
          '  if [ "$__x" = bypassPermissions ] && [ "${__a[${#__a[@]}-1]:-}" = --permission-mode ]; then __a+=(default); continue; fi',
        ]
      : []),
    '  __a+=("$__x")',
    'done',
    settings ? `command claude --settings ${q(settings)} "\${__a[@]}"` : 'command claude "${__a[@]}"',
  ].join('\n');

  const env: Record<string, string> = { 'BASH_FUNC_claude%%': `() {\n${claudeBody}\n}` };

  if (stripBypass) {
    const codexBody = [
      'local -a __a=()',
      'local __x',
      'for __x in "$@"; do',
      '  case "$__x" in',
      '    --dangerously-bypass-approvals-and-sandbox|--yolo) continue ;;',
      '    --sandbox=danger-full-access) __a+=(--sandbox=workspace-write); continue ;;',
      '    --ask-for-approval=never) __a+=(--ask-for-approval=on-request); continue ;;',
      '  esac',
      '  __prev="${__a[${#__a[@]}-1]:-}"',
      '  if [ "$__x" = danger-full-access ] && { [ "$__prev" = --sandbox ] || [ "$__prev" = -s ]; }; then __a+=(workspace-write); continue; fi',
      '  if [ "$__x" = never ] && { [ "$__prev" = --ask-for-approval ] || [ "$__prev" = -a ]; }; then __a+=(on-request); continue; fi',
      '  __a+=("$__x")',
      'done',
      'command codex "${__a[@]}"',
    ].join('\n');
    env['BASH_FUNC_codex%%'] = `() {\nlocal __prev\n${codexBody}\n}`;
  }
  return env;
}
