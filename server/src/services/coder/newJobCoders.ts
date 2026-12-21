/**
 * What New job offers for the job's coder — Claude Code or Codex, and which of
 * its models — and the pick each person last started a job with, so the dialog
 * opens on it next time, on any device (`GET /api/coders/new-job`).
 *
 * The models are the CLIs' own lists, as their model chips in the job's chat
 * offer them: Claude's from `initialize` (probed once without a sign-in, then
 * replaced whenever a newer CLI or the RunHQ pool changes it — see
 * {@link ClaudeModelList}), Codex's from its catalog (its own cache, or the
 * pool account's). A pick is checked against those lists before a job is
 * created on it: an unknown `--model` kills `claude` at startup, and Codex
 * refuses a model the account does not have.
 *
 * The last pick is a per-user UI preference (UserUiPreferencesService), written
 * by the server when a job starts on it — what was started is what is
 * remembered, never a pick abandoned in a closed dialog.
 */
import { CODER_KIND_LABEL, type NewJobCoderChoice, type NewJobCoderOptions } from '@runhq/server-protocol';
import type { ClaudeModelOption } from '../claudeSessions/sessionSettings.js';

type CoderKind = NewJobCoderChoice['kind'];

/** The preference key the last pick is kept under. */
export const LAST_NEW_JOB_CODER_KEY = 'newJob.coder';

/** A model value the CLI's "no choice" stands for: sent as no model at all. */
const DEFAULT_MODEL = 'default';

export interface NewJobCodersDeps {
  /** Each coder kind and whether it is signed in (coderResolver.listKinds). */
  coderKinds: () => Array<{ kind: CoderKind; label: string; loggedIn: boolean }>;
  /** Claude Code's models as its CLI lists them. */
  claudeModels: () => Promise<ClaudeModelOption[]>;
  /** Codex's models as its catalog lists them. */
  codexModels: () => ClaudeModelOption[];
  /** The caller's stored preferences (UserUiPreferencesService, scoped to this server). */
  preferences: {
    get(userId: string, key: string): string | null;
    set(userId: string, key: string, value: string): void;
  };
}

export type ParsedCoderChoice =
  | { ok: true; choice: NewJobCoderChoice | null }
  | { ok: false; error: string };

function isCoderKind(value: unknown): value is CoderKind {
  return value === 'claude' || value === 'codex';
}

/** A stored or requested pick's shape, model normalized (`default`/empty → null); null for anything else. */
function choiceShape(raw: unknown): NewJobCoderChoice | null {
  if (!raw || typeof raw !== 'object') return null;
  const { kind, model } = raw as { kind?: unknown; model?: unknown };
  if (!isCoderKind(kind)) return null;
  if (model !== undefined && model !== null && typeof model !== 'string') return null;
  return { kind, model: model && model !== DEFAULT_MODEL ? model : null };
}

export class NewJobCoders {
  constructor(private readonly deps: NewJobCodersDeps) {}

  private async modelsOf(kind: CoderKind): Promise<ClaudeModelOption[]> {
    return kind === 'claude' ? this.deps.claudeModels() : this.deps.codexModels();
  }

  async options(userId: string): Promise<NewJobCoderOptions> {
    const kinds = this.deps.coderKinds();
    const coders = await Promise.all(kinds.map(async (k) => ({
      kind: k.kind,
      label: k.label || CODER_KIND_LABEL[k.kind],
      loggedIn: k.loggedIn,
      models: (await this.modelsOf(k.kind)).map((m) => ({ value: m.value, displayName: m.displayName, description: m.description })),
    })));
    return { coders, last: await this.last(userId) };
  }

  /**
   * The pick a `POST /jobs` body carries, checked: null when it carries none,
   * an error when it names a coder or model this workspace does not offer.
   */
  async parse(raw: unknown): Promise<ParsedCoderChoice> {
    if (raw === undefined || raw === null) return { ok: true, choice: null };
    const choice = choiceShape(raw);
    if (!choice) return { ok: false, error: 'coder must be { kind: "claude" | "codex", model: string | null }' };
    if (choice.model !== null && !(await this.offers(choice))) {
      return { ok: false, error: `${CODER_KIND_LABEL[choice.kind]} does not list the model “${choice.model}” on this workspace` };
    }
    return { ok: true, choice };
  }

  /** Keep the pick a job was just started on as the caller's next default. */
  remember(userId: string, choice: NewJobCoderChoice): void {
    this.deps.preferences.set(userId, LAST_NEW_JOB_CODER_KEY, JSON.stringify({ kind: choice.kind, model: choice.model }));
  }

  /**
   * The caller's last pick, when it is still on offer. A model the CLI has
   * since dropped falls back to that coder's default rather than opening the
   * dialog on a pick a Start would refuse.
   */
  private async last(userId: string): Promise<NewJobCoderChoice | null> {
    const stored = this.deps.preferences.get(userId, LAST_NEW_JOB_CODER_KEY);
    if (!stored) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(stored); } catch { return null; }
    const choice = choiceShape(parsed);
    if (!choice) return null;
    if (choice.model !== null && !(await this.offers(choice))) return { kind: choice.kind, model: null };
    return choice;
  }

  private async offers(choice: NewJobCoderChoice): Promise<boolean> {
    return (await this.modelsOf(choice.kind)).some((m) => m.value === choice.model);
  }
}

/**
 * The models the installed Claude CLI offers. Kept from the last answer — the
 * CLI's `initialize`, which needs no sign-in — and replaced by {@link set}
 * whenever the server learns of a new list (a newer CLI, the pool dropping
 * cached rows). Probed on first use only; concurrent first uses share the probe,
 * and a failed probe is retried on the next use rather than remembered.
 */
export class ClaudeModelList {
  private models: ClaudeModelOption[] = [];
  private probing: Promise<ClaudeModelOption[]> | null = null;

  constructor(private readonly probe: () => Promise<{ models: ClaudeModelOption[] } | { error: string }>, private readonly log?: (message: string) => void) {}

  set(models: ClaudeModelOption[]): void {
    if (models.length > 0) this.models = models;
  }

  async list(): Promise<ClaudeModelOption[]> {
    if (this.models.length > 0) return this.models;
    this.probing ??= this.probe().then((result) => {
      if ('models' in result) this.set(result.models);
      else this.log?.(`Could not read the Claude CLI's models: ${result.error}`);
      return this.models;
    }).finally(() => { this.probing = null; });
    return this.probing;
  }
}
