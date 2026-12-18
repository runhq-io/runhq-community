/**
 * Per-project coder gateways: where a project's Claude Code and Codex send
 * their model calls when not to the CLI's own sign-in (a LiteLLM, Bedrock or
 * Vertex gateway for Claude Code; an OpenAI-compatible Responses endpoint,
 * Ollama's included, for Codex). Rows in `project_coder_gateways`
 * (db/index.ts); tokens in the secrets store ({@link AiKeyVault}), never
 * returned — a view says only whether one is set.
 *
 * A project with no gateway launches its coders exactly as before: nothing is
 * added to their environment or flags (the cloud's RunHQ pool, which works
 * through the CLI's own settings file, is untouched).
 *
 * As with model providers, a token never follows an edited URL: pointing a
 * gateway at another endpoint takes the token again.
 */
import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { CoderGatewayView } from '@runhq/server-protocol';
import type { AiKeyVault } from '../modelProvider/byo/AiKeyVault.js';
import { ModelProviderConfigError, normalizeEndpoint } from '../modelProvider/byo/ConfiguredModels.js';
import { codexGatewayConfigArgs, coderGatewayJobEnv, type CoderGatewayLaunch } from './coderGatewayLaunch.js';

interface Raw {
  project_id: string;
  claude_base_url: string | null;
  claude_model: string | null;
  codex_base_url: string | null;
  codex_model: string | null;
  updated_at: number;
}

/** `authToken`: a string sets it, absent keeps it (the gateway needs one, so it cannot be cleared on its own). */
export interface ClaudeGatewayInput {
  baseUrl: string;
  authToken?: string;
  model?: string | null;
}

/** `apiKey`: a string sets it, null clears it (a keyless endpoint: Ollama), absent keeps it. */
export interface CodexGatewayInput {
  baseUrl: string;
  apiKey?: string | null;
  model: string;
}

/** Each side: an object sets it, null removes it, absent leaves it as it is. */
export interface CoderGatewayInput {
  claude?: ClaudeGatewayInput | null;
  codex?: CodexGatewayInput | null;
}

/** Secret names for a project's tokens. Project ids are not secret-name safe, so they are hashed. */
export function gatewayTokenRef(projectId: string, coder: 'claude' | 'codex'): string {
  const digest = createHash('sha256').update(projectId).digest('hex').slice(0, 24).toUpperCase();
  return `CODER_GATEWAY_${digest}_${coder.toUpperCase()}`;
}

const cleanSecret = (value: string, what: string): string => {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n]/.test(trimmed)) throw new ModelProviderConfigError(`${what} must be one line of text.`, 400);
  return trimmed;
};

const cleanModel = (value: string | null | undefined, what: string, required: boolean): string | null => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    if (required) throw new ModelProviderConfigError(`${what} needs a model.`, 400);
    return null;
  }
  if (trimmed.length > 200 || /\s/.test(trimmed)) throw new ModelProviderConfigError(`${what}: "${trimmed}" is not a model id.`, 400);
  return trimmed;
};

export class CoderGateways {
  constructor(
    private readonly sqlite: Database,
    private readonly keys: Pick<AiKeyVault, 'get' | 'set' | 'delete' | 'has'>,
    private readonly now: () => number = Date.now,
  ) {}

  view(projectId: string): CoderGatewayView {
    const row = this.row(projectId);
    return {
      projectId,
      claude: row?.claude_base_url
        ? { baseUrl: row.claude_base_url, hasAuthToken: this.keys.has(gatewayTokenRef(projectId, 'claude')), model: row.claude_model }
        : null,
      codex: row?.codex_base_url && row.codex_model
        ? { baseUrl: row.codex_base_url, hasApiKey: this.keys.has(gatewayTokenRef(projectId, 'codex')), model: row.codex_model }
        : null,
      updatedAt: row ? new Date(row.updated_at).toISOString() : null,
    };
  }

  set(projectId: string, input: CoderGatewayInput): CoderGatewayView {
    const row = this.row(projectId);
    let claudeBase = row?.claude_base_url ?? null;
    let claudeModel = row?.claude_model ?? null;
    let codexBase = row?.codex_base_url ?? null;
    let codexModel = row?.codex_model ?? null;
    const writes: Array<() => void> = [];
    const claudeRef = gatewayTokenRef(projectId, 'claude');
    const codexRef = gatewayTokenRef(projectId, 'codex');

    if (input.claude === null) {
      claudeBase = null;
      claudeModel = null;
      writes.push(() => this.keys.delete(claudeRef));
    } else if (input.claude) {
      const baseUrl = normalizeEndpoint(input.claude.baseUrl, 'Claude Code gateway URL');
      const token = input.claude.authToken === undefined ? undefined : cleanSecret(input.claude.authToken, 'The gateway token');
      const keepsToken = token === undefined && baseUrl === claudeBase && this.keys.has(claudeRef);
      if (token === undefined && !keepsToken) {
        throw new ModelProviderConfigError(
          claudeBase && baseUrl !== claudeBase
            ? 'A new gateway URL takes its token again: the old one is never sent to another endpoint.'
            : 'The Claude Code gateway needs its token (ANTHROPIC_AUTH_TOKEN): without one, Claude Code would send its own sign-in to the gateway.',
          baseUrl !== claudeBase && claudeBase ? 409 : 400,
        );
      }
      claudeBase = baseUrl;
      claudeModel = cleanModel(input.claude.model, 'The Claude Code gateway', false);
      if (token !== undefined) writes.push(() => this.keys.set(claudeRef, token));
    }

    if (input.codex === null) {
      codexBase = null;
      codexModel = null;
      writes.push(() => this.keys.delete(codexRef));
    } else if (input.codex) {
      const baseUrl = normalizeEndpoint(input.codex.baseUrl, 'Codex provider URL');
      if (codexBase && baseUrl !== codexBase && input.codex.apiKey === undefined && this.keys.has(codexRef)) {
        throw new ModelProviderConfigError('A new provider URL takes its key again (or clear it): the old one is never sent to another endpoint.', 409);
      }
      codexBase = baseUrl;
      codexModel = cleanModel(input.codex.model, 'The Codex provider', true);
      const key = input.codex.apiKey;
      if (key === null) writes.push(() => this.keys.delete(codexRef));
      else if (key !== undefined) {
        const clean = cleanSecret(key, 'The Codex provider key');
        writes.push(() => this.keys.set(codexRef, clean));
      }
    }

    for (const write of writes) write();
    if (!claudeBase && !codexBase) {
      this.sqlite.prepare('DELETE FROM project_coder_gateways WHERE project_id = ?').run(projectId);
    } else {
      this.sqlite
        .prepare(`
          INSERT INTO project_coder_gateways (project_id, claude_base_url, claude_model, codex_base_url, codex_model, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id) DO UPDATE SET
            claude_base_url = excluded.claude_base_url, claude_model = excluded.claude_model,
            codex_base_url = excluded.codex_base_url, codex_model = excluded.codex_model, updated_at = excluded.updated_at
        `)
        .run(projectId, claudeBase, claudeModel, codexBase, codexModel, this.now());
    }
    return this.view(projectId);
  }

  /** Remove both gateways and their tokens (a project deleted, or the owner turning them off). */
  clear(projectId: string): void {
    this.set(projectId, { claude: null, codex: null });
  }

  /**
   * What a coder of `projectId` launches with — tokens included, for the
   * launching surface only. Empty for no project or no gateway. A Claude
   * gateway whose token is gone is left out (never launched tokenless).
   */
  launchFor(projectId: string | null | undefined): CoderGatewayLaunch {
    if (!projectId) return {};
    const row = this.row(projectId);
    if (!row) return {};
    const launch: CoderGatewayLaunch = {};
    const claudeToken = row.claude_base_url ? this.keys.get(gatewayTokenRef(projectId, 'claude')) : null;
    if (row.claude_base_url && claudeToken) launch.claude = { baseUrl: row.claude_base_url, authToken: claudeToken, model: row.claude_model };
    if (row.codex_base_url && row.codex_model) {
      launch.codex = { baseUrl: row.codex_base_url, apiKey: this.keys.get(gatewayTokenRef(projectId, 'codex')), model: row.codex_model };
    }
    return launch;
  }

  private row(projectId: string): Raw | null {
    return (this.sqlite.prepare('SELECT * FROM project_coder_gateways WHERE project_id = ?').get(projectId) as Raw | undefined) ?? null;
  }
}

/**
 * The two hooks a job's launch takes the gateway through, for the server's
 * wiring: `env` joins the job shell's env (`jobShellEnv` → TerminalSessionManager
 * and every chat-owned coder, via `coderJobEnv`), `codexConfig` is
 * `JobCodexSessionDeps.codexConfig`, and `codexGateway` (whether the job's
 * Codex has a gateway, so needs no ChatGPT sign-in) `JobCodexSessionDeps.codexGateway`.
 * Read on every launch, so an edit applies to the next coder started.
 */
export function coderGatewayJobHooks(
  gateways: Pick<CoderGateways, 'launchFor'>,
  projectOfJob: (jobId: string) => string | null | undefined,
): { env: (jobId: string) => Record<string, string>; codexConfig: (jobId: string) => string[]; codexGateway: (jobId: string) => boolean } {
  return {
    env: (jobId) => coderGatewayJobEnv(gateways.launchFor(projectOfJob(jobId))),
    codexConfig: (jobId) => codexGatewayConfigArgs(gateways.launchFor(projectOfJob(jobId)).codex),
    codexGateway: (jobId) => !!gateways.launchFor(projectOfJob(jobId)).codex,
  };
}
