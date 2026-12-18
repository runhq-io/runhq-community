/**
 * The knobs a Claude Code session has, and which of them can move while the
 * process is running — verified against claude 2.1.263–2.1.268's stream-json
 * control protocol (see the probe notes in ClaudeCodeSessionManager):
 *
 *   permission mode   live: `control_request { subtype: 'set_permission_mode' }`
 *   model             live: `control_request { subtype: 'set_model' }`
 *   effort            set at spawn (`--effort`); no `set_effort` subtype
 *                     exists, so the chat changes it by re-attaching with
 *                     `--resume` — which the UI says out loud rather than
 *                     pretending it took effect. What the CLI actually RUNS
 *                     at is another matter: with no flag it resolves a level
 *                     itself (`effortLevel` in settings.json, else the
 *                     model's default, clamped by `maxEffortLevel`) and never
 *                     volunteers it — not in `initialize`, not in
 *                     `system/init`. It answers `get_settings` with it
 *                     (`applied.effort`, verified 2.1.268), so that is read
 *                     back after spawn and after every model change (a model
 *                     without effort, Haiku, reports `null`).
 *
 * The lists mirror `claude --help`. They exist to validate what is handed to
 * the spawn (an unknown `--permission-mode` kills the process at startup and
 * would be misread as a login failure), not to second-guess the CLI: for live
 * changes the CLI's own control_response is the authority.
 */

export const CLAUDE_PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'manual', 'dontAsk', 'bypassPermissions'] as const;
export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[number];

export const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ClaudeEffortLevel = (typeof CLAUDE_EFFORT_LEVELS)[number];

export function isClaudePermissionMode(value: unknown): value is ClaudePermissionMode {
  return typeof value === 'string' && (CLAUDE_PERMISSION_MODES as readonly string[]).includes(value);
}

export function isClaudeEffortLevel(value: unknown): value is ClaudeEffortLevel {
  return typeof value === 'string' && (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(value);
}

/**
 * The effort a `get_settings` answer says the session is running at.
 *
 * `applied.effort` is the CLI's own resolution of flag → env → settings →
 * model default, so it is adopted verbatim rather than re-derived here:
 * a level → that level; `null` → the model has no effort (announced as none,
 * so the menu selects nothing rather than a stale level); anything else —
 * an older CLI that does not answer this request, or a level this build
 * does not know — → `undefined`, meaning "keep what is known".
 */
export function appliedEffortFrom(response: Record<string, unknown>): ClaudeEffortLevel | null | undefined {
  const applied = response.applied;
  if (!applied || typeof applied !== 'object') return undefined;
  const effort = (applied as Record<string, unknown>).effort;
  if (effort === null) return null;
  return isClaudeEffortLevel(effort) ? effort : undefined;
}

/** One entry of the `models` list the CLI returns from `initialize`. */
export interface ClaudeModelOption {
  /** What `set_model` / `--model` accept (`default`, `opus[1m]`, `sonnet`, …). */
  value: string;
  /** The concrete model it resolves to (`claude-opus-5[1m]`). */
  resolvedModel: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
}

/** The session's current settings, as announced to clients in `runhq:settings`. */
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

/** Content the chat can put in a user turn: text, and images as base64 blocks (verified accepted). */
export type ClaudeUserContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** Base64 bytes per image — the API's own ceiling is ~5 MB decoded. */
const MAX_IMAGE_BASE64_CHARS = 7_000_000;

/** Validate a client-supplied content array; null when anything in it is not a shape we send. */
export function sanitizeUserContent(raw: unknown): ClaudeUserContentBlock[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: ClaudeUserContentBlock[] = [];
  for (const block of raw) {
    if (!block || typeof block !== 'object') return null;
    const b = block as Record<string, unknown>;
    if (b.type === 'text') {
      if (typeof b.text !== 'string') return null;
      out.push({ type: 'text', text: b.text });
    } else if (b.type === 'image') {
      const source = b.source as Record<string, unknown> | undefined;
      if (!source || source.type !== 'base64' || typeof source.media_type !== 'string' || typeof source.data !== 'string') return null;
      if (!IMAGE_MEDIA_TYPES.has(source.media_type) || source.data.length > MAX_IMAGE_BASE64_CHARS) return null;
      out.push({ type: 'image', source: { type: 'base64', media_type: source.media_type, data: source.data } });
    } else {
      return null;
    }
  }
  return out;
}
