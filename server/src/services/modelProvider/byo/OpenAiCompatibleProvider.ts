/**
 * openai-compatible — any OpenAI Chat Completions endpoint: OpenAI itself,
 * Ollama, LM Studio, vLLM, OpenRouter, Groq, a LiteLLM proxy… `baseUrl` is the
 * API root the endpoint documents (`https://api.openai.com/v1`,
 * `http://localhost:11434/v1`); the key, when there is one, goes there as a
 * bearer and nowhere else.
 *
 * These servers differ in what they honour, and a model's name says nothing
 * reliable about it, so a structured call uses what the model was MEASURED
 * (or declared) to support, best first:
 *
 *   json_schema   `response_format: { type: 'json_schema', strict }`: the
 *                 server constrains decoding to the strict form of the schema
 *                 (`strictSchema.ts`), read back with `dropNulls`
 *   tool          a forced call of the answer tool (`tool_choice` naming it)
 *   json_mode     `response_format: { type: 'json_object' }` with the schema
 *                 in the instructions
 *
 * Every structured answer is checked against the tool's schema
 * (`schemaCheck.ts`) whichever way it came: several servers accept a
 * `response_format` or `tool_choice` and quietly ignore it.
 *
 * A model with no known structured mode refuses a structured call as
 * `unsupported` — the state `ServerAiStatus.capabilityIssues` shows ahead of
 * time — rather than hoping prose parses.
 */
import { ModelCallError, type ModelCall, type StructuredModelCall } from '../ModelProvider.js';
import { dropNulls, toStrictSchema } from '../strictSchema.js';
import { joinUrl, parseJsonObject, ProviderRefusal, requestJson } from './providerHttp.js';
import { schemaViolation } from './schemaCheck.js';
import {
  modelOf,
  PROBE_MAX_TOKENS,
  PROBE_SCHEMA,
  PROBE_SYSTEM,
  PROBE_TOOL,
  PROBE_USER,
  type ByoModelProvider,
  type ByoProviderOptions,
  type ModelProbe,
  type ProbeOptions,
  type WireHints,
} from './types.js';
import type { StructuredOutputMode } from '@runhq/server-protocol';

export const OPENAI_API_URL = 'https://api.openai.com/v1';

interface ChatChoice {
  message?: {
    content?: string | null;
    tool_calls?: Array<{ type?: string; function?: { name?: string; arguments?: string } }>;
  };
}

interface ChatReply {
  choices?: ChatChoice[];
}

/**
 * Fields of a `/models` entry that state a context window, as the servers that
 * state one spell it: OpenRouter, Groq and LM Studio `context_length` /
 * `context_window`, vLLM `max_model_len`, LM Studio's v0 API `max_context_length`.
 */
const CONTEXT_FIELDS = ['context_length', 'context_window', 'max_model_len', 'max_context_length'] as const;

export class OpenAiCompatibleProvider implements ByoModelProvider {
  readonly id = 'openai-compatible' as const;

  constructor(private readonly options: ByoProviderOptions) {}

  private get base(): string {
    return this.options.baseUrl ?? OPENAI_API_URL;
  }

  async text(call: ModelCall): Promise<string> {
    const reply = await this.chat(call, {});
    const text = reply.choices?.[0]?.message?.content?.trim();
    if (!text) throw new ModelCallError(`${call.caller}: the model returned no text`, 'failed', this.id);
    return text;
  }

  async structured(call: StructuredModelCall): Promise<Record<string, unknown>> {
    const model = modelOf(call, this.id);
    const mode = this.options.settingsOf?.(model)?.capabilities.structuredOutput?.[0];
    if (!mode) {
      throw new ModelCallError(
        `${call.caller}: ${model} has no known way to answer in a fixed shape. Test it in Settings › AI, or declare what it supports.`,
        'unsupported',
        this.id,
      );
    }
    return this.structuredVia(mode, call);
  }

  /**
   * Measure the model: can it be reached at all (a plain call, which also
   * learns the token-limit field), then each structured mode and tool calling
   * with the smallest request that proves it, then its context window from
   * `/models` when the server states one.
   */
  async probe(model: string, options: ProbeOptions): Promise<ModelProbe> {
    const base = { role: 'labeling' as const, caller: 'Model test', system: PROBE_SYSTEM, user: PROBE_USER, model, maxTokens: PROBE_MAX_TOKENS, timeoutMs: options.timeoutMs, ...(options.signal ? { signal: options.signal } : {}) };
    const wire = await this.learnWire(base);
    const call: StructuredModelCall = { ...base, tool: PROBE_TOOL };
    const works = async (mode: StructuredOutputMode): Promise<boolean> => {
      try {
        const answer = await this.structuredVia(mode, call, wire);
        return answer.ok === true;
      } catch (err) {
        // Not supported, ignored, or answered wrongly: the mode does not work. Anything that is not about the
        // request (a revoked key, a rate limit, a dead server mid-probe) is not a measurement: it ends the probe.
        if (err instanceof ModelCallError && (err.failure === 'bad_request' || err.failure === 'failed')) return false;
        throw err;
      }
    };
    const structuredOutput: StructuredOutputMode[] = [];
    for (const mode of ['json_schema', 'tool', 'json_mode'] as const) {
      if (await works(mode)) structuredOutput.push(mode);
    }
    return {
      capabilities: { toolCalling: structuredOutput.includes('tool'), structuredOutput, contextTokens: await this.contextOf(model, options) },
      wire,
    };
  }

  /** A plain call; a refusal naming `max_tokens` as the field it rejects means the model wants `max_completion_tokens`. */
  private async learnWire(call: ModelCall): Promise<WireHints> {
    try {
      await this.chat(call, {}, { tokenLimitParam: 'max_tokens' });
      return { tokenLimitParam: 'max_tokens' };
    } catch (err) {
      if (!(err instanceof ProviderRefusal && err.failure === 'bad_request' && err.fields.param === 'max_tokens')) throw err;
    }
    await this.chat(call, {}, { tokenLimitParam: 'max_completion_tokens' });
    return { tokenLimitParam: 'max_completion_tokens' };
  }

  private async structuredVia(mode: StructuredOutputMode, call: StructuredModelCall, wire?: WireHints): Promise<Record<string, unknown>> {
    const schema = call.tool.input_schema;
    let answer: Record<string, unknown> | null;
    if (mode === 'json_schema') {
      const reply = await this.chat(call, {
        response_format: { type: 'json_schema', json_schema: { name: call.tool.name, description: call.tool.description, strict: true, schema: toStrictSchema(schema) } },
      }, wire);
      const parsed = parseJsonObject(reply.choices?.[0]?.message?.content ?? '');
      answer = parsed ? dropNulls(parsed) : null;
    } else if (mode === 'tool') {
      const reply = await this.chat(call, {
        tools: [{ type: 'function', function: { name: call.tool.name, description: call.tool.description, parameters: schema } }],
        tool_choice: { type: 'function', function: { name: call.tool.name } },
      }, wire);
      const fn = reply.choices?.[0]?.message?.tool_calls?.find((t) => t.function?.name === call.tool.name)?.function;
      answer = fn?.arguments ? parseJsonObject(fn.arguments) : null;
    } else {
      const reply = await this.chat(
        { ...call, system: `${call.system}\n\nAnswer with one JSON object and nothing else. It must match this JSON Schema:\n${JSON.stringify(schema)}` },
        { response_format: { type: 'json_object' } },
        wire,
      );
      answer = parseJsonObject(reply.choices?.[0]?.message?.content ?? '');
    }
    if (!answer) throw new ModelCallError(`${call.caller}: the model returned no result`, 'failed', this.id);
    const violation = schemaViolation(answer, schema);
    if (violation) throw new ModelCallError(`${call.caller}: the model's answer does not match the schema (${violation})`, 'failed', this.id);
    return answer;
  }

  private async chat(call: ModelCall, extra: Record<string, unknown>, wireOverride?: WireHints): Promise<ChatReply> {
    const model = modelOf(call, this.id);
    const wire = wireOverride ?? this.options.settingsOf?.(model)?.wire ?? {};
    return (await requestJson({
      caller: call.caller,
      provider: this.id,
      url: joinUrl(this.base, 'chat/completions'),
      headers: this.headers(),
      body: {
        model,
        messages: [
          { role: 'system', content: call.system },
          { role: 'user', content: call.user },
        ],
        [wire.tokenLimitParam ?? 'max_tokens']: call.maxTokens,
        stream: false,
        ...extra,
      },
      timeoutMs: call.timeoutMs,
      ...(call.signal ? { signal: call.signal } : {}),
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
    })) as ChatReply;
  }

  /** The model's context window as `/models` states it; null when the server does not (OpenAI's own, Ollama's). */
  private async contextOf(model: string, options: ProbeOptions): Promise<number | null> {
    let listing: unknown;
    try {
      listing = await requestJson({
        caller: 'Model test',
        provider: this.id,
        method: 'GET',
        url: joinUrl(this.base, 'models'),
        headers: this.headers(),
        timeoutMs: options.timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      });
    } catch {
      // A server without a listing still answers calls; its window stays as declared.
      return null;
    }
    const data = (listing as { data?: unknown }).data;
    const entry = Array.isArray(data) ? data.find((m) => m && typeof m === 'object' && (m as { id?: unknown }).id === model) : undefined;
    if (!entry) return null;
    for (const field of CONTEXT_FIELDS) {
      const value = (entry as Record<string, unknown>)[field];
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    }
    return null;
  }

  private headers(): Record<string, string> {
    return this.options.apiKey ? { Authorization: `Bearer ${this.options.apiKey}` } : {};
  }
}
