/**
 * What a configured ("bring your own") model provider is to the server: a
 * {@link ModelProvider} that answers on the model the call names, and can be
 * PROBED for what that model can do — so the router reads capabilities that
 * were measured (or that the owner declared), never ones guessed from a
 * model's name.
 */
import type { ModelCapabilities, ModelProviderKind } from '@runhq/server-protocol';
import type { ModelProvider } from '../ModelProvider.js';

/** Details of how to talk to one model that a probe found and calls need (not capabilities a person cares about). */
export interface WireHints {
  /**
   * openai-compatible: the request field that bounds the answer's length.
   * OpenAI's newer models refuse `max_tokens` (asking for
   * `max_completion_tokens`); most other compatible servers know only
   * `max_tokens`. The probe learns which from the refusal's `param`.
   */
  tokenLimitParam?: 'max_tokens' | 'max_completion_tokens';
}

/** What the server goes by for one model: its effective capabilities and wire hints. */
export interface ModelSettings {
  capabilities: ModelCapabilities;
  wire: WireHints;
}

export interface ByoProviderOptions {
  /** The endpoint; null: the kind's public API. The only place the key is ever sent. */
  baseUrl: string | null;
  apiKey: string | null;
  /** What is known of a model (declared over probed); null: nothing yet. */
  settingsOf?: (model: string) => ModelSettings | null;
  fetch?: typeof fetch;
}

export interface ProbeOptions {
  /** Bound for each request the probe makes. */
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ModelProbe {
  capabilities: ModelCapabilities;
  wire: WireHints;
}

/**
 * A configured provider. Its calls need `call.model` (the router binds the
 * mapped model onto every call); a call without one is a programming error.
 */
export interface ByoModelProvider extends ModelProvider {
  readonly id: ModelProviderKind;
  /**
   * Measure what `model` can do with a few minimal requests. Throws the first
   * request's {@link ModelCallError} when the provider cannot be used at all
   * (a wrong key, an unknown model, an endpoint that is not there); a
   * capability it lacks is a `false` / missing mode, not a throw.
   */
  probe(model: string, options: ProbeOptions): Promise<ModelProbe>;
}

/** A tiny answer shape the probes ask for. */
export const PROBE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok'],
  properties: { ok: { type: 'boolean', description: 'Always true.' } },
} as const;

export const PROBE_TOOL = {
  name: 'report',
  description: 'Report that you are working.',
  input_schema: PROBE_SCHEMA as unknown as Record<string, unknown>,
};

export const PROBE_SYSTEM = 'You are a connectivity check. Do exactly what is asked, nothing else.';
export const PROBE_USER = 'Report ok = true.';
/** Room for the probe's tiny answer (and a reasoning model's few hidden tokens before it). */
export const PROBE_MAX_TOKENS = 256;

/** The model id of a call: bound by the router. */
export function modelOf(call: { model?: string; caller: string }, provider: ModelProviderKind): string {
  if (!call.model) throw new Error(`${call.caller}: a ${provider} call needs a model (the router binds the configured one)`);
  return call.model;
}
