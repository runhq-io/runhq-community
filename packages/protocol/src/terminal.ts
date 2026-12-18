/**
 * Reserved label for the chat-side terminal that the server pre-creates for
 * every chat/agentic job (see `JobCreator`, `POST /jobs`, and the agent
 * reinitialize/restart routes).
 *
 * It is intentionally NOT `terminal_1`: a workflow Terminal node defaults to
 * `terminal_1`, and `resolveOrCreate` matches sessions by label. If the
 * pre-created chat terminal shared that label, a workflow's command and the
 * chat-side command would both write into the same PTY — the original
 * "why isn't my workflow `claude` actually running?" footgun. Keeping a
 * distinct reserved label guarantees the two never collide.
 *
 * This is an internal identifier, never something the user typed, so the UI
 * must not surface it verbatim — see `terminalDisplayLabel`.
 */
export const CHAT_TERMINAL_LABEL = 'terminal_chat';

/**
 * Canonical pattern for an auto-numbered terminal label (`terminal_1`,
 * `terminal_2`, …). This is the SINGLE source of truth: `TerminalSessionManager`
 * uses it to compute the next free number, and the UI uses it to recognize a
 * system-generated label that should be prettified rather than shown verbatim.
 *
 * It deliberately does not match `terminal_chat` (no digits) or a custom
 * user-chosen label like `terminal_server`.
 */
export const NUMBERED_TERMINAL_LABEL_RE = /^terminal_([1-9]\d*)$/;

/**
 * True when a terminal session's label is the reserved chat-side sentinel.
 */
export function isReservedChatTerminalLabel(label: string | null | undefined): boolean {
  return label === CHAT_TERMINAL_LABEL;
}

/**
 * Map a raw terminal session label to the human-facing name shown on its tab.
 *
 * Auto-generated, system-assigned labels are internal identifiers the user
 * never chose, so they are prettified rather than leaked verbatim:
 *   - `terminal_chat`       → `Terminal`     (the singular chat-side terminal)
 *   - `terminal_<n>`        → `Terminal <n>` (auto-numbered / workflow default)
 *
 * Any other label is treated as a deliberate user/workflow choice (e.g.
 * `server`, `tests`, a custom workflow Terminal node id) and returned
 * unchanged so multi-terminal setups stay distinguishable.
 *
 * Empty/missing labels return `Terminal` as a safe default.
 */
export function terminalDisplayLabel(label: string | null | undefined): string {
  if (!label) return 'Terminal';
  if (label === CHAT_TERMINAL_LABEL) return 'Terminal';
  const numbered = label.match(NUMBERED_TERMINAL_LABEL_RE);
  if (numbered) return `Terminal ${numbered[1]}`;
  return label;
}

/** Longest name a person can give a terminal tab. */
export const TERMINAL_TITLE_MAX_LENGTH = 64;

/**
 * Canonical form of a person-given terminal tab name: control characters
 * (newlines, escapes) become spaces, runs of whitespace collapse, the ends are
 * trimmed and the result is capped at {@link TERMINAL_TITLE_MAX_LENGTH}
 * code points. Anything that leaves nothing — or isn't a string — is `null`,
 * which means "no name": the tab falls back to its automatic label.
 */
export function normalizeTerminalTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return Array.from(cleaned).slice(0, TERMINAL_TITLE_MAX_LENGTH).join('').trimEnd();
}
