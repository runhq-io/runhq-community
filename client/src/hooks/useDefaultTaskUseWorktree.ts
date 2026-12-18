import { useServerSettingsStore } from '@runhq/ui';

/**
 * The server-wide default for the "Run on an isolated branch" checkbox shown
 * when creating or assigning a task (Server Settings → Agent Defaults).
 *
 * When the owner turns this off, the checkbox starts unchecked everywhere and
 * the AI assignment suggestion stops proposing a worktree — running on an
 * isolated branch becomes an explicit, manual human choice. Servers that never
 * configured the setting (and any moment before the settings hydrate) get
 * `true`, which is how the checkbox behaved before the setting existed.
 */
export function useDefaultTaskUseWorktree(): boolean {
  return useServerSettingsStore((s) => s.settings?.defaultTaskUseWorktree ?? true);
}
