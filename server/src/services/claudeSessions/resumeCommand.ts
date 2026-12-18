/**
 * The command that picks a conversation up in a terminal, carrying the
 * settings the chat was using so nothing is silently dropped on the way back.
 *
 * Verified against claude 2.1.263: `--model`, `--permission-mode` and
 * `--effort` are all honoured on `--resume`. The model is restored by the CLI
 * anyway (it is the conversation's), the permission mode is NOT — a flagless
 * resume comes back in `default` — so the mode is the flag that matters.
 * Bypass is spelled `--dangerously-skip-permissions`, the way the job's own
 * coder launch spells it.
 */
import { isClaudeEffortLevel, isClaudePermissionMode } from './sessionSettings.js';

export interface ResumeSettings {
  model?: string | null;
  permissionMode?: string | null;
  effort?: string | null;
}

/** A value safe to put on a command line unquoted; anything else is dropped rather than quoted. */
const PLAIN_ARG = /^[A-Za-z0-9._[\]:-]+$/;

export function claudeResumeCommand(claudeSessionId: string, settings: ResumeSettings = {}): string {
  const parts = ['claude', '--resume', claudeSessionId];
  if (settings.model && PLAIN_ARG.test(settings.model)) parts.push('--model', settings.model);
  if (settings.permissionMode === 'bypassPermissions') parts.push('--dangerously-skip-permissions');
  else if (settings.permissionMode && settings.permissionMode !== 'default' && isClaudePermissionMode(settings.permissionMode)) {
    parts.push('--permission-mode', settings.permissionMode);
  }
  if (isClaudeEffortLevel(settings.effort)) parts.push('--effort', settings.effort);
  return parts.join(' ');
}
