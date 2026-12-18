/**
 * anthropic-key — the Anthropic Messages API on the owner's own API key
 * (or an Anthropic-compatible endpoint the owner names: `baseUrl`).
 *
 * The same request the hosted proxy forwards (`RunhqHostedProvider`): a text
 * call is a plain message; a structured call forces the answer tool
 * (`tool_choice: { type: 'tool' }`), so the answer is the tool's input. The
 * key goes to `baseUrl` only: the SDK client is this provider's own, and
 * redirects are refused rather than followed with the key.
 */
import Anthropic from '@anthropic-ai/sdk';
import { ModelCallError, type ModelCall, type StructuredModelCall } from '../ModelProvider.js';
import { failureOfResponse, originOf, readProviderError } from './providerHttp.js';
import { schemaViolation } from './schemaCheck.js';
import {
  modelOf,
  PROBE_MAX_TOKENS,
  PROBE_SYSTEM,
  PROBE_TOOL,
  PROBE_USER,
  type ByoModelProvider,
  type ByoProviderOptions,
  type ModelProbe,
  type ProbeOptions,
} from './types.js';

export const ANTHROPIC_API_URL = 'https://api.anthropic.com';

type ContentBlock = { type: string; text?: string; name?: string; input?: unknown };

export class AnthropicKeyProvider implements ByoModelProvider {
  readonly id = 'anthropic-key' as const;
  private readonly client: Anthropic;

  constructor(private readonly options: ByoProviderOptions) {
    this.client = new Anthropic({
      // An endpoint that needs none (a local gateway) still gets a value: the SDK refuses to start without one.
      apiKey: options.apiKey ?? 'none',
      baseURL: options.baseUrl ?? ANTHROPIC_API_URL,
      // The router owns retrying (it does not): a call's time is the caller's, not the SDK's back-off.
      maxRetries: 0,
      fetchOptions: { redirect: 'error' },
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async text(call: ModelCall): Promise<string> {
    const content = await this.create(call, {});
    const text = content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('').trim();
    if (!text) throw new ModelCallError(`${call.caller}: the model returned no text`, 'failed', this.id);
    return text;
  }

  async structured(call: StructuredModelCall): Promise<Record<string, unknown>> {
    const content = await this.create(call, { tools: [call.tool], tool_choice: { type: 'tool', name: call.tool.name } });
    const toolUse = content.find((b) => b.type === 'tool_use' && b.name === call.tool.name);
    if (!toolUse || typeof toolUse.input !== 'object' || toolUse.input === null || Array.isArray(toolUse.input)) {
      throw new ModelCallError(`${call.caller}: the model returned no result`, 'failed', this.id);
    }
    const violation = schemaViolation(toolUse.input, call.tool.input_schema);
    if (violation) throw new ModelCallError(`${call.caller}: the model's answer does not match the schema (${violation})`, 'failed', this.id);
    return toolUse.input as Record<string, unknown>;
  }

  /**
   * One forced tool call: it proves the key, the model and tool use at once.
   * The Models API states no context window, so that stays as declared.
   */
  async probe(model: string, options: ProbeOptions): Promise<ModelProbe> {
    await this.structured({
      role: 'labeling',
      caller: 'Model test',
      system: PROBE_SYSTEM,
      user: PROBE_USER,
      model,
      maxTokens: PROBE_MAX_TOKENS,
      timeoutMs: options.timeoutMs,
      tool: PROBE_TOOL,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return { capabilities: { toolCalling: true, structuredOutput: ['tool'], contextTokens: null }, wire: {} };
  }

  private async create(call: ModelCall, toolFields: Record<string, unknown>): Promise<ContentBlock[]> {
    try {
      const message = await this.client.messages.create(
        {
          model: modelOf(call, this.id),
          system: [{ type: 'text', text: call.system, ...(call.cacheSystem ? { cache_control: { type: 'ephemeral' as const } } : {}) }],
          messages: [{ role: 'user', content: call.user }],
          max_tokens: call.maxTokens,
          ...toolFields,
        } as Anthropic.MessageCreateParamsNonStreaming,
        { timeout: call.timeoutMs, ...(call.signal ? { signal: call.signal } : {}) },
      );
      return message.content as ContentBlock[];
    } catch (err) {
      throw this.failureOf(call, err);
    }
  }

  private failureOf(call: ModelCall, err: unknown): ModelCallError {
    if (err instanceof ModelCallError) return err;
    if (err instanceof Anthropic.APIUserAbortError) return new ModelCallError(`${call.caller}: cancelled`, 'failed', this.id);
    if (err instanceof Anthropic.APIConnectionTimeoutError) {
      return new ModelCallError(`${call.caller}: anthropic-key did not answer within ${Math.round(call.timeoutMs / 1000)}s`, 'timeout', this.id);
    }
    if (err instanceof Anthropic.APIConnectionError) {
      const where = originOf(this.options.baseUrl ?? ANTHROPIC_API_URL);
      return new ModelCallError(`${call.caller}: could not reach anthropic-key at ${where}: ${err.message}`, 'network', this.id);
    }
    if (err instanceof Anthropic.APIError && typeof err.status === 'number') {
      const fields = readProviderError(err.error);
      const said = fields.message ? `: ${fields.message.slice(0, 300)}` : '';
      return new ModelCallError(
        `${call.caller}: anthropic-key refused (HTTP ${err.status}${fields.type ? ` ${fields.type}` : ''})${said}`,
        failureOfResponse(err.status, fields),
        this.id,
        { status: err.status, ...(fields.type ? { code: fields.type } : {}) },
      );
    }
    return new ModelCallError(`${call.caller}: ${err instanceof Error ? err.message : String(err)}`, 'failed', this.id);
  }
}
