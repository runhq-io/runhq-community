/**
 * gemini — Google's Generative Language API (`models/{model}:generateContent`)
 * on the owner's API key, sent as `x-goog-api-key` to `baseUrl` only.
 *
 * Structured calls, by what the model was measured (or declared) to support:
 *
 *   json_schema   `responseMimeType: application/json` + `responseSchema`, the
 *                 API's OpenAPI-subset schema ({@link toGeminiSchema})
 *   tool          a forced function call (`functionCallingConfig.mode: ANY`)
 *   json_mode     `responseMimeType: application/json` alone, the schema in the instructions
 *
 * The subset cannot say everything a tool schema can (no
 * `additionalProperties`, no `const`), so every answer is checked against the
 * tool's own schema (`schemaCheck.ts`) before a caller sees it.
 */
import type { StructuredOutputMode } from '@runhq/server-protocol';
import { ModelCallError, type ModelCall, type StructuredModelCall } from '../ModelProvider.js';
import { joinUrl, parseJsonObject, requestJson } from './providerHttp.js';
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

export const GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta';

type Schema = Record<string, unknown>;
const isObject = (v: unknown): v is Schema => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A JSON Schema restated as the API's `Schema` object: upper-case types, a
 * nullable flag in place of a `null` type, string enums marked as such, the
 * property order kept. Keywords it has no word for are left out (the answer
 * is checked against the original anyway).
 */
export function toGeminiSchema(schema: Schema): Schema {
  const out: Schema = {};
  let types = typeof schema.type === 'string' ? [schema.type] : Array.isArray(schema.type) ? (schema.type as string[]) : [];
  if (types.includes('null')) {
    out.nullable = true;
    types = types.filter((t) => t !== 'null');
  }
  if (types.length > 0) out.type = types[0]!.toUpperCase();
  if (typeof schema.description === 'string') out.description = schema.description;
  const values = Array.isArray(schema.enum) ? schema.enum : 'const' in schema ? [schema.const] : null;
  if (values) {
    if (values.includes(null)) out.nullable = true;
    const strings = values.filter((v): v is string => typeof v === 'string');
    if (strings.length > 0) {
      out.type ??= 'STRING';
      out.format = 'enum';
      out.enum = strings;
    }
  }
  for (const key of ['minItems', 'maxItems', 'minimum', 'maximum', 'minLength', 'maxLength'] as const) {
    if (typeof schema[key] === 'number') out[key] = schema[key];
  }
  if (isObject(schema.properties)) {
    const properties: Schema = {};
    for (const [key, value] of Object.entries(schema.properties)) properties[key] = isObject(value) ? toGeminiSchema(value) : {};
    out.properties = properties;
    out.propertyOrdering = Object.keys(properties);
    out.type ??= 'OBJECT';
    if (Array.isArray(schema.required)) out.required = (schema.required as unknown[]).filter((k) => typeof k === 'string' && k in properties);
  }
  if (isObject(schema.items)) out.items = toGeminiSchema(schema.items);
  const branches = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (branches) {
    // A `{ type: 'null' }` branch is the API's nullable flag; the rest stay a union.
    const rest = branches.filter((b) => !(isObject(b) && b.type === 'null'));
    if (rest.length < branches.length) out.nullable = true;
    if (rest.length === 1 && isObject(rest[0])) Object.assign(out, toGeminiSchema(rest[0]), out.nullable ? { nullable: true } : {});
    else if (rest.length > 1) out.anyOf = rest.map((b) => (isObject(b) ? toGeminiSchema(b) : {}));
  }
  return out;
}

interface Part {
  text?: string;
  thought?: boolean;
  functionCall?: { name?: string; args?: unknown };
}

interface GenerateReply {
  candidates?: Array<{ content?: { parts?: Part[] }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
}

export class GeminiProvider implements ByoModelProvider {
  readonly id = 'gemini' as const;

  constructor(private readonly options: ByoProviderOptions) {}

  async text(call: ModelCall): Promise<string> {
    const text = this.textOf(call, await this.generate(call, {}));
    if (!text) throw new ModelCallError(`${call.caller}: the model returned no text`, 'failed', this.id);
    return text;
  }

  async structured(call: StructuredModelCall): Promise<Record<string, unknown>> {
    const model = modelOf(call, this.id);
    const settings = this.options.settingsOf?.(model);
    // Never tested and nothing declared: responseSchema is the API's own structured output, so it is the one to try.
    const mode = settings ? settings.capabilities.structuredOutput?.[0] : 'json_schema';
    if (!mode) {
      throw new ModelCallError(`${call.caller}: ${model} cannot answer in a fixed shape (its last test found no way to).`, 'unsupported', this.id);
    }
    return this.structuredVia(mode, call);
  }

  async probe(model: string, options: ProbeOptions): Promise<ModelProbe> {
    const call: StructuredModelCall = {
      role: 'labeling', caller: 'Model test', system: PROBE_SYSTEM, user: PROBE_USER, model, maxTokens: PROBE_MAX_TOKENS,
      timeoutMs: options.timeoutMs, tool: PROBE_TOOL, ...(options.signal ? { signal: options.signal } : {}),
    };
    // Reachable at all, with this key and model: the info read throws the provider's refusal when not.
    const contextTokens = await this.contextOf(model, options);
    const structuredOutput: StructuredOutputMode[] = [];
    for (const mode of ['json_schema', 'tool', 'json_mode'] as const) {
      try {
        if ((await this.structuredVia(mode, call)).ok === true) structuredOutput.push(mode);
      } catch (err) {
        if (!(err instanceof ModelCallError && (err.failure === 'bad_request' || err.failure === 'failed'))) throw err;
      }
    }
    return { capabilities: { toolCalling: structuredOutput.includes('tool'), structuredOutput, contextTokens }, wire: {} };
  }

  private async structuredVia(mode: StructuredOutputMode, call: StructuredModelCall): Promise<Record<string, unknown>> {
    const schema = call.tool.input_schema;
    let answer: Record<string, unknown> | null;
    if (mode === 'tool') {
      const reply = await this.generate(call, {
        tools: [{ functionDeclarations: [{ name: call.tool.name, description: call.tool.description, parameters: toGeminiSchema(schema) }] }],
        toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [call.tool.name] } },
      });
      const fn = this.partsOf(reply).find((p) => p.functionCall?.name === call.tool.name)?.functionCall;
      answer = isObject(fn?.args) ? fn.args : null;
    } else if (mode === 'json_schema') {
      const reply = await this.generate(call, {}, { responseMimeType: 'application/json', responseSchema: toGeminiSchema(schema) });
      answer = parseJsonObject(this.textOf(call, reply));
    } else {
      const reply = await this.generate(
        { ...call, system: `${call.system}\n\nAnswer with one JSON object and nothing else. It must match this JSON Schema:\n${JSON.stringify(schema)}` },
        {},
        { responseMimeType: 'application/json' },
      );
      answer = parseJsonObject(this.textOf(call, reply));
    }
    if (!answer) throw new ModelCallError(`${call.caller}: the model returned no result`, 'failed', this.id);
    const violation = schemaViolation(answer, schema);
    if (violation) throw new ModelCallError(`${call.caller}: the model's answer does not match the schema (${violation})`, 'failed', this.id);
    return answer;
  }

  private partsOf(reply: GenerateReply): Part[] {
    return reply.candidates?.[0]?.content?.parts ?? [];
  }

  /** The answer's text (its thought parts left out); a blocked prompt is a failed call that says so. */
  private textOf(call: ModelCall, reply: GenerateReply): string {
    const blocked = reply.promptFeedback?.blockReason;
    if (blocked) throw new ModelCallError(`${call.caller}: gemini refused the prompt (${blocked})`, 'failed', this.id);
    return this.partsOf(reply).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('').trim();
  }

  private async generate(call: ModelCall, extra: Record<string, unknown>, generationConfig: Record<string, unknown> = {}): Promise<GenerateReply> {
    return (await requestJson({
      caller: call.caller,
      provider: this.id,
      url: joinUrl(this.base, `${this.modelPath(modelOf(call, this.id))}:generateContent`),
      headers: this.headers(),
      body: {
        systemInstruction: { parts: [{ text: call.system }] },
        contents: [{ role: 'user', parts: [{ text: call.user }] }],
        generationConfig: { maxOutputTokens: call.maxTokens, ...generationConfig },
        ...extra,
      },
      timeoutMs: call.timeoutMs,
      ...(call.signal ? { signal: call.signal } : {}),
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
    })) as GenerateReply;
  }

  /** `inputTokenLimit` from the model's info: the read that also proves the key and the model. */
  private async contextOf(model: string, options: ProbeOptions): Promise<number | null> {
    const info = (await requestJson({
      caller: 'Model test',
      provider: this.id,
      method: 'GET',
      url: joinUrl(this.base, this.modelPath(model)),
      headers: this.headers(),
      timeoutMs: options.timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
    })) as { inputTokenLimit?: unknown };
    return typeof info.inputTokenLimit === 'number' && info.inputTokenLimit > 0 ? info.inputTokenLimit : null;
  }

  /** `models/<id>`, whether the owner wrote the id with its `models/` prefix or without. */
  private modelPath(model: string): string {
    const id = model.startsWith('models/') ? model.slice('models/'.length) : model;
    return `models/${encodeURIComponent(id)}`;
  }

  private get base(): string {
    return this.options.baseUrl ?? GEMINI_API_URL;
  }

  private headers(): Record<string, string> {
    return this.options.apiKey ? { 'x-goog-api-key': this.options.apiKey } : {};
  }
}
