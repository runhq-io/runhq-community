/**
 * Does a value match a tool's `input_schema`? The check behind every
 * structured answer a configured provider gives that its API did not already
 * constrain (JSON mode, a tool call on a server that does not enforce the
 * parameters, Gemini's schema subset): an answer that does not match is a
 * failed call, never an object the caller trusts.
 *
 * The JSON Schema keywords the server's answer tools use: `type` (one or a
 * list), `properties`, `required`, `additionalProperties` (false or a schema),
 * `enum`, `const`, `items`, `minItems`/`maxItems`, `anyOf`/`oneOf`/`allOf`,
 * `minimum`/`maximum`, `minLength`/`maxLength`. A keyword outside that set is
 * not checked: an answer is never refused for something this cannot read.
 */

type Schema = Record<string, unknown>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
  const actual = typeOf(value);
  return actual === type || (type === 'number' && actual === 'integer');
}

/** The first way `value` breaks `schema`, as `path: what`; null when it matches. */
export function schemaViolation(value: unknown, schema: unknown, path = '$'): string | null {
  if (!isObject(schema)) return null;
  const types = typeof schema.type === 'string' ? [schema.type] : Array.isArray(schema.type) ? (schema.type as string[]) : null;
  if (types && !types.some((t) => matchesType(value, t))) return `${path}: expected ${types.join(' or ')}, got ${typeOf(value)}`;
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) return `${path}: not one of the allowed values`;
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) return `${path}: not the required value`;

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      const v = schemaViolation(value, branch, path);
      if (v) return v;
    }
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    const branches = schema[key];
    if (Array.isArray(branches) && branches.length > 0 && !branches.some((b) => schemaViolation(value, b, path) === null)) {
      return `${path}: matches none of the allowed shapes`;
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) return `${path}: shorter than ${schema.minLength}`;
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) return `${path}: longer than ${schema.maxLength}`;
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return `${path}: below ${schema.minimum}`;
    if (typeof schema.maximum === 'number' && value > schema.maximum) return `${path}: above ${schema.maximum}`;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return `${path}: fewer than ${schema.minItems} items`;
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return `${path}: more than ${schema.maxItems} items`;
    if (isObject(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        const v = schemaViolation(value[i], schema.items, `${path}[${i}]`);
        if (v) return v;
      }
    }
  }
  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && !(key in value)) return `${path}: missing ${key}`;
      }
    }
    for (const [key, v] of Object.entries(value)) {
      const sub = properties[key];
      if (sub !== undefined) {
        const violation = schemaViolation(v, sub, `${path}.${key}`);
        if (violation) return violation;
      } else if (schema.additionalProperties === false) {
        return `${path}: unexpected property ${key}`;
      } else if (isObject(schema.additionalProperties)) {
        const violation = schemaViolation(v, schema.additionalProperties, `${path}.${key}`);
        if (violation) return violation;
      }
    }
  }
  return null;
}

export type { Schema };
