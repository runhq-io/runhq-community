/**
 * The composer's `/` and `@` menus, as the CLI itself answers them.
 *
 * Commands: the `initialize` control response lists every slash command the
 * session can run, with descriptions — built-ins, skills, plugin and project
 * commands (`system/init` carries only the names). The CLI replaces that list
 * mid-session with `system/commands_changed` (skills found while it works).
 * Some of the listed commands only exist in the TUI; `system/init` names
 * those in `terminal_slash_commands`, and they are left out of the menu
 * because a `--print` session cannot run them.
 *
 * Files: the `file_suggestions` control request answers `@` completion with
 * the TUI's own index — fuzzy-ranked, .gitignore-aware, scoped to the
 * session's working folder. Verified on 2.1.337: the first request of a
 * process starts the index and answers from what is ready, which is the
 * folder's top level for an empty query and nothing for any other until the
 * index is built (well under a second on this monorepo).
 */

/** One row of the `/` menu. */
export interface ClaudeSlashCommand {
  /** What follows the slash. Namespaced for plugins (`superpowers:brainstorming`). */
  name: string;
  /** One line for the menu: the CLI's `menuDescription` when it has one. */
  description: string;
  /** What the command takes (`<model>`, `[interval] [prompt]`); '' for nothing. */
  argumentHint: string;
  /** Other names that run it (`/cost` → `/usage`). */
  aliases: string[];
  /** Claude Code's own command, rather than a skill or a user, project or plugin command. */
  builtin: boolean;
  /** Where a non-built-in one comes from, in the CLI's words (`project`, `user`), when it says. */
  source: string | null;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * The menu rows from a CLI command list (`initialize.commands`,
 * `commands_changed.commands`). Malformed rows are skipped, never thrown on.
 */
export function slashCommandsFrom(raw: unknown): ClaudeSlashCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: ClaudeSlashCommand[] = [];
  const seen = new Set<string>();
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const name = str(r.name).trim();
    // A display name with a space cannot be sent as `/name` (see the SDK's SlashCommand).
    if (!name || /\s/.test(name) || seen.has(name)) continue;
    seen.add(name);
    // `descriptionEnding` is the source suffix the CLI appends (" (project)"):
    // shown as its own label, not as part of the sentence.
    const ending = str(r.descriptionEnding);
    const full = str(r.description);
    const description = str(r.menuDescription) || (ending && full.endsWith(ending) ? full.slice(0, -ending.length) : full);
    const source = ending.trim().replace(/^\((.*)\)$/, '$1').trim();
    out.push({
      name,
      description: description.trim(),
      argumentHint: str(r.argumentHint).trim(),
      aliases: Array.isArray(r.aliases) ? r.aliases.filter((a): a is string => typeof a === 'string' && a.length > 0) : [],
      builtin: r.builtin === true,
      source: source || null,
    });
  }
  return out;
}

/** The TUI-only command names a `system/init` event lists; null when it lists none (an older CLI). */
export function terminalOnlyCommandsFrom(init: Record<string, unknown>): Set<string> | null {
  const raw = init.terminal_slash_commands;
  if (!Array.isArray(raw)) return null;
  return new Set(raw.filter((n): n is string => typeof n === 'string'));
}

/** Longest `@` query passed to the CLI: a path, not a document. */
export const MAX_FILE_QUERY_LENGTH = 512;

/** The paths a `file_suggestions` response offers, best first; folders end in `/`. */
export function fileSuggestionPathsFrom(response: Record<string, unknown>): string[] {
  const raw = response.suggestions;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((s) => {
    const p = s && typeof s === 'object' ? (s as { path?: unknown }).path : null;
    return typeof p === 'string' && p ? [p] : [];
  });
}
