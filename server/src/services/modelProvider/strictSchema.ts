/**
 * A tool's `input_schema`, restated under STRICT structured-output rules for
 * the coder CLIs' schema flags (`claude --json-schema`, `codex exec
 * --output-schema`) — and the answer read back into the tool's own form.
 *
 * Codex's flag is backed by OpenAI structured outputs: every property of an
 * object must be listed in `required`, and every object must set
 * `additionalProperties: false`. A tool schema says "optional" by leaving a
 * property out of `required`; the strict form says it by making the property
 * required and nullable. Claude's flag accepts the same strict form, so one
 * schema serves both (`github/auditEngine.ts` AUDIT_CLI_SCHEMA is this
 * transformation done by hand).
 *
 * `dropNulls` undoes the encoding on the way back: an optional property the
 * model answered `null` is absent, as it would be from a forced tool call.
 */

type Schema = Record<string, unknown>;

const isObject = (v: unknown): v is Schema => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `schema` admitting null as well. */
function nullable(schema: Schema): Schema {
  const out: Schema = { ...schema };
  if (Array.isArray(out.enum) && !out.enum.includes(null)) out.enum = [...out.enum, null];
  if (typeof out.type === 'string') out.type = out.type === 'null' ? 'null' : [out.type, 'null'];
  else if (Array.isArray(out.type)) out.type = out.type.includes('null') ? out.type : [...out.type, 'null'];
  // No `type` at all (an `anyOf`, or an untyped property): say so with a union.
  else return { anyOf: [schema, { type: 'null' }] };
  return out;
}

const typeIncludes = (schema: Schema, name: string): boolean =>
  schema.type === name || (Array.isArray(schema.type) && schema.type.includes(name));

/** The strict form of `schema`, recursively. The input is not modified. */
export function toStrictSchema(schema: Schema): Schema {
  const out: Schema = { ...schema };
  if (isObject(out.properties)) {
    const required = new Set(Array.isArray(out.required) ? (out.required as unknown[]).filter((k): k is string => typeof k === 'string') : []);
    const properties: Schema = {};
    for (const [key, value] of Object.entries(out.properties)) {
      const strict = isObject(value) ? toStrictSchema(value) : {};
      properties[key] = required.has(key) ? strict : nullable(strict);
    }
    out.properties = properties;
    out.required = Object.keys(properties);
    out.additionalProperties = false;
  } else if (typeIncludes(out, 'object')) {
    // An object with no declared properties can hold nothing under strict rules.
    out.properties = {};
    out.required = [];
    out.additionalProperties = false;
  }
  if (isObject(out.items)) out.items = toStrictSchema(out.items);
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = out[key];
    if (Array.isArray(branches)) out[key] = branches.map((b) => (isObject(b) ? toStrictSchema(b) : b));
  }
  return out;
}

/** `value` without the object properties that are null, recursively (array elements are kept as they are). */
export function dropNulls<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => dropNulls(v)) as T;
  if (!isObject(value)) return value;
  const out: Schema = {};
  for (const [key, v] of Object.entries(value)) {
    if (v !== null) out[key] = dropNulls(v);
  }
  return out as T;
}
