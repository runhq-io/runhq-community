/**
 * The Claude CLI's gateway keys: the two env entries in a config dir's own
 * `settings.json` that point every coder started from it at an
 * Anthropic-compatible gateway (RunHQ's pool in the cloud edition,
 * `ee/services/inference/RunhqInference.ts`), and what the shared server reads
 * of them (a confined coder's copy, a run that loads no settings).
 *
 *   ANTHROPIC_BASE_URL    the gateway
 *   ANTHROPIC_AUTH_TOKEN  the workspace's token for it
 *
 * Also `ClaudePool`: what the shared server asks of such a pool, whichever
 * edition provides one (`ServerEdition.createClaudePool`).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RunhqInferenceView } from '@runhq/server-protocol';
import type { ClaudeConfigLocation } from './claudeConfig.js';
import { writeFileAtomic } from '../../utils/writeFileAtomic.js';

export const GATEWAY_ENV_KEYS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'] as const;

/** A request this will not carry out, with the HTTP status that says why. */
export class RunhqInferenceError extends Error {
  constructor(message: string, readonly status: 409 | 502 | 503) {
    super(message);
    this.name = 'RunhqInferenceError';
  }
}

function settingsPath(location: ClaudeConfigLocation): string {
  return path.join(location.configDir, 'settings.json');
}

/** The CLI's settings file as an object. A file that is there but is no JSON object is not ours to overwrite. */
function readSettings(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  if (text.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RunhqInferenceError(`${file} is not valid JSON. Fix it, then try again.`, 409);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new RunhqInferenceError(`${file} is not a JSON object. Fix it, then try again.`, 409);
  return parsed as Record<string, unknown>;
}

function envOf(settings: Record<string, unknown>): Record<string, unknown> {
  return settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env) ? { ...(settings.env as Record<string, unknown>) } : {};
}

/**
 * What the CLI cached from its account bootstrap (`/api/claude_cli/bootstrap`)
 * the last time this config dir was signed in to Claude directly — the
 * account's extra model rows, their costs, its model access, its org default.
 *
 * On the gateway the CLI never asks again (2.1.322 debug: `[Bootstrap] Skipped:
 * no usable OAuth, WIF, or API key`), yet it keeps offering those rows, and in
 * place of its own: a workspace signed in on Nov 11 kept `claude-fable-5-1[1m]`
 * as its Fable, on a CLI whose built-in Fable is 5.2, for as long as it stayed
 * on the pool. They describe an account the coder no longer runs on, so they
 * go when the gateway goes in; a direct sign-in later fetches them afresh.
 */
const ACCOUNT_BOOTSTRAP_CACHE_KEYS = [
  'additionalModelOptionsCache',
  'additionalModelOptionsAnsweredAt',
  'additionalModelCostsCache',
  'modelAccessCache',
  'orgModelDefaultCache',
] as const;

/** Drop the bootstrap answers above from the CLI's `.claude.json`. True when there were any. */
export function dropAccountBootstrapCache(location: ClaudeConfigLocation): boolean {
  let config: unknown;
  try {
    config = JSON.parse(fs.readFileSync(location.globalConfigPath, 'utf8'));
  } catch {
    return false; // absent, or mid-write by the CLI: the next pass gets it
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  const present = ACCOUNT_BOOTSTRAP_CACHE_KEYS.filter((key) => key in config);
  if (present.length === 0) return false;
  const next = { ...(config as Record<string, unknown>) };
  for (const key of present) delete next[key];
  writeFileAtomic(location.globalConfigPath, `${JSON.stringify(next, null, 2)}\n`, 0o600);
  return true;
}

/**
 * Point the CLI at the gateway. Rewrites the settings only when that changes
 * them; returns whether the model list the CLI offers changed (see
 * {@link dropAccountBootstrapCache}).
 */
export function writeGatewayKeys(location: ClaudeConfigLocation, baseUrl: string, token: string): boolean {
  const modelsChanged = dropAccountBootstrapCache(location);
  const file = settingsPath(location);
  const settings = readSettings(file);
  const env = envOf(settings);
  if (env.ANTHROPIC_BASE_URL === baseUrl && env.ANTHROPIC_AUTH_TOKEN === token) return modelsChanged;
  fs.mkdirSync(location.configDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify({ ...settings, env: { ...env, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: token } }, null, 2)}\n`, 0o600);
  return modelsChanged;
}

export type GatewayKeys = Record<(typeof GATEWAY_ENV_KEYS)[number], string>;

/**
 * The gateway keys the CLI at `location` runs on: both, or null. A run that
 * loads no settings (`--setting-sources ''`) never sees them, so it must be
 * handed them, or it runs signed out while every other coder here is on the pool.
 */
export function readGatewayKeys(location: ClaudeConfigLocation): GatewayKeys | null {
  let env: Record<string, unknown>;
  try {
    env = envOf(readSettings(settingsPath(location)));
  } catch {
    return null; // unreadable or not an object: no keys the CLI could be running on either
  }
  const baseUrl = env.ANTHROPIC_BASE_URL;
  const token = env.ANTHROPIC_AUTH_TOKEN;
  return typeof baseUrl === 'string' && typeof token === 'string' ? { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: token } : null;
}

/** Take the gateway's keys back out. A value someone else set is left where it is. */
export function clearGatewayKeys(location: ClaudeConfigLocation, baseUrl: string, token: string): void {
  const file = settingsPath(location);
  const settings = readSettings(file);
  const env = envOf(settings);
  let changed = false;
  if (env.ANTHROPIC_BASE_URL === baseUrl) {
    delete env.ANTHROPIC_BASE_URL;
    changed = true;
  }
  if (env.ANTHROPIC_AUTH_TOKEN === token) {
    delete env.ANTHROPIC_AUTH_TOKEN;
    changed = true;
  }
  if (!changed) return;
  const { env: _old, ...rest } = settings;
  const next = Object.keys(env).length > 0 ? { ...rest, env } : rest;
  writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, 0o600);
}

/**
 * A pool of Claude accounts the workspace's coders can run on through a
 * gateway, with no Anthropic sign-in here (cloud: RunHQ pool).
 *
 * Events:
 *   'change'    ()   anything `view()` shows moved
 *   'capacity'  (model: string | null)  the gateway has room again for `model`, after a turn on it was refused
 *   'models'    ()   the models the CLI offers changed (stale account rows dropped)
 */
/** Whose accounts a pool call goes to: Claude's (Claude Code) or ChatGPT's (Codex). */
export type PoolProvider = 'anthropic' | 'openai';

export interface ClaudePool {
  start(): void;
  stop(): void;
  /** Whether the coders run on the pool now. */
  isLive(): boolean;
  /** Whether Codex runs on the pool now (its `config.toml` provider, codexSessions/codexGateway.ts). */
  isCodexLive(): boolean;
  /** The token Codex runs on now; null while it is not on the pool. */
  codexToken(): string | null;
  view(): RunhqInferenceView | null;
  /** Re-read whether the pool is offered here, now. */
  refresh(): Promise<void>;
  /** The gateway's speech-to-text connection while the pool is live. */
  voiceConnection(): { token: string; baseUrl: string } | null;
  /** Add the pool and put every coder on it. Rejects with {@link RunhqInferenceError}. */
  add(): Promise<void>;
  /** Put coders back on the pool, already added here. */
  use(): void;
  stopUsing(): void;
  /** Take the pool off and revoke its token. */
  remove(): Promise<void>;
  /** The gateway refused a token (`refused`, when the coder can say which): take a new one. */
  renewToken(options?: { refused?: string }): Promise<void>;
  /** A turn on `model` was refused for capacity on `provider`'s accounts: say 'capacity' when it has room. */
  awaitCapacity(model?: string | null, provider?: PoolProvider): void;
  on(event: 'change' | 'models' | 'codex', listener: () => void): this;
  on(event: 'capacity', listener: (model: string | null, provider: PoolProvider) => void): this;
}
