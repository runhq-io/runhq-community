/**
 * Outsider text, driven by the output schema (spec, "Outsider text"). This
 * task adds the closed-schema rule; Task 3 adds the framer.
 */
import { asUntrustedData } from '../outsiderText.js';
import type { JsonSchema } from './types.js';

export class OutsiderFramingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutsiderFramingError';
  }
}

/**
 * Every object that names its properties must be CLOSED
 * (`additionalProperties: false`), or a field nobody declared would ride
 * through the parse and past the framer. Records (no `properties`) are fine:
 * their values are walked by the value schema.
 */
export function assertClosedSchema(schema: JsonSchema, where: string): void {
  const visit = (node: unknown, path: string): void => {
    if (!node || typeof node !== 'object') return;
    const n = node as JsonSchema;
    if (n.properties && typeof n.properties === 'object' && n.additionalProperties !== false) {
      throw new Error(`${where}: the output object at ${path || '(root)'} must be closed (use z.object, not z.looseObject)`);
    }
    for (const [key, value] of Object.entries(n)) {
      if (key === 'properties' || key === '$defs' || key === 'definitions') {
        for (const [child, sub] of Object.entries((value ?? {}) as Record<string, unknown>)) visit(sub, `${path}/${key}/${child}`);
      } else if (key === 'items' && Array.isArray(value)) {
        // draft-07 tuple: `items` is the list of element schemas.
        value.forEach((sub, i) => visit(sub, `${path}/items/${i}`));
      } else if (key === 'items' || key === 'additionalItems' || key === 'additionalProperties') {
        visit(value, `${path}/${key}`);
      } else if (key === 'prefixItems' || key === 'anyOf' || key === 'oneOf' || key === 'allOf') {
        (value as unknown[]).forEach((sub, i) => visit(sub, `${path}/${key}/${i}`));
      }
    }
  };
  visit(schema, '');
}

/**
 * The element schemas of an array node, in both dialects: 2020-12 tuples are
 * `prefixItems` with `items` as the rest schema; draft-07 tuples are an
 * ARRAY-valued `items` with `additionalItems` as the rest schema; a plain
 * array is an object-valued `items`. `rest` is null when elements past the
 * prefix have no schema (absent, or `false`).
 */
function arrayShape(n: JsonSchema): { prefix: JsonSchema[]; rest: JsonSchema | null } {
  const asSchema = (v: unknown): JsonSchema | null => (isPlainObject(v) ? (v as JsonSchema) : null);
  if (Array.isArray(n.prefixItems)) return { prefix: n.prefixItems as JsonSchema[], rest: asSchema(n.items) };
  if (Array.isArray(n.items)) return { prefix: n.items as JsonSchema[], rest: asSchema(n.additionalItems) };
  return { prefix: [], rest: asSchema(n.items) };
}

function lookup(root: JsonSchema, ref: string): JsonSchema {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) throw new OutsiderFramingError(`unsupported $ref ${ref}`);
  let node: unknown = root;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    node = (node as Record<string, unknown> | undefined)?.[key];
  }
  if (!node || typeof node !== 'object') throw new OutsiderFramingError(`unresolved $ref ${ref}`);
  return node as JsonSchema;
}

function resolve(node: JsonSchema, root: JsonSchema): JsonSchema {
  let current = node;
  const seen = new Set<string>();
  while (typeof current.$ref === 'string') {
    if (seen.has(current.$ref)) throw new OutsiderFramingError(`circular $ref ${current.$ref}`);
    seen.add(current.$ref);
    current = lookup(root, current.$ref);
  }
  return current;
}

/**
 * Whether a node marks its value(s) as outsider. Checks all nodes on the $ref
 * chain (start and every intermediate), the resolved target, and all branches
 * of anyOf/oneOf/allOf unions and array items/prefixItems.
 *
 * Includes cycle protection: tracks visited schema nodes to prevent infinite
 * recursion on recursive schemas (e.g. recursive unions). A node on the current
 * path returns false (its marks are already being checked higher up).
 */
export function isOutsider(node: JsonSchema, root: JsonSchema): boolean {
  const visited = new Set<JsonSchema | string>();
  return isOutsiderImpl(node, root, visited);
}

function isOutsiderImpl(node: JsonSchema, root: JsonSchema, visited: Set<JsonSchema | string>): boolean {
  // Check this node itself
  if (node.outsider === true) return true;

  // Check every node on the $ref chain
  let current = node;
  const refChainSeen = new Set<string>();
  while (typeof current.$ref === 'string') {
    if (refChainSeen.has(current.$ref)) throw new OutsiderFramingError(`circular $ref ${current.$ref}`);
    refChainSeen.add(current.$ref);
    current = lookup(root, current.$ref);
    // Check this intermediate node
    if (current.outsider === true) return true;
  }

  // Mark this resolved node as visited (by object identity)
  if (visited.has(current)) return false;
  visited.add(current);

  // After resolving, check branches and items
  const n = current;

  // Any element schema is outsider (regardless of type): tuple prefix
  // (prefixItems, or a draft-07 array-valued items) or the rest schema.
  const { prefix, rest } = arrayShape(n);
  if (prefix.some((item) => isOutsiderImpl(item, root, visited))) return true;
  if (rest && isOutsiderImpl(rest, root, visited)) return true;
  // Any anyOf branch is outsider
  const anyOf = n.anyOf as JsonSchema[] | undefined;
  if (anyOf && anyOf.some((branch) => isOutsiderImpl(branch, root, visited))) return true;
  // Any oneOf branch is outsider
  const oneOf = n.oneOf as JsonSchema[] | undefined;
  if (oneOf && oneOf.some((branch) => isOutsiderImpl(branch, root, visited))) return true;
  // Any allOf member is outsider
  const allOf = n.allOf as JsonSchema[] | undefined;
  if (allOf && allOf.some((member) => isOutsiderImpl(member, root, visited))) return true;
  return false;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Merge properties from allOf members and the node itself. */
function mergeAllOfProperties(node: JsonSchema, root: JsonSchema): Record<string, JsonSchema> | undefined {
  const allOf = node.allOf as JsonSchema[] | undefined;
  const result: Record<string, JsonSchema> = {};
  let hasProperties = false;

  if (node.properties && typeof node.properties === 'object') {
    Object.assign(result, node.properties as Record<string, JsonSchema>);
    hasProperties = true;
  }

  if (allOf) {
    for (const member of allOf) {
      const resolved = resolve(member, root);
      if (resolved.properties && typeof resolved.properties === 'object') {
        Object.assign(result, resolved.properties as Record<string, JsonSchema>);
        hasProperties = true;
      }
    }
  }

  return hasProperties ? result : undefined;
}

function walk(value: unknown, node: JsonSchema, root: JsonSchema): unknown {
  let n = resolve(node, root);
  const branches = (n.anyOf ?? n.oneOf) as JsonSchema[] | undefined;

  if (branches) {
    // Fail-closed union handling
    if (Array.isArray(value)) {
      // Merge array branches
      const arrayBranches = branches.map((b) => resolve(b, root)).filter((b) => b.type === 'array' || b.type === undefined);
      if (arrayBranches.length === 0) throw new OutsiderFramingError('no matching array branch in union');
      // Collect items/prefixItems schemas from all array branches
      const itemSchemas: JsonSchema[] = [];
      for (const b of arrayBranches) {
        const { prefix, rest } = arrayShape(b);
        itemSchemas.push(...prefix);
        if (rest) itemSchemas.push(rest);
      }
      if (itemSchemas.length === 0) throw new OutsiderFramingError('no branch in union has items or prefixItems for array');
      const mergedItemSchema = itemSchemas.length === 1 ? itemSchemas[0]! : { anyOf: itemSchemas };
      return value.map((v) => walk(v, mergedItemSchema, root));
    } else if (isPlainObject(value)) {
      // Fail-closed object union: collect all object branches whose keys cover the value's keys
      const objectBranches = branches.map((b) => resolve(b, root)).filter((b) => !!b.properties);
      if (objectBranches.length === 0) throw new OutsiderFramingError('no matching object branch in union');

      const candidates: Array<Record<string, JsonSchema>> = objectBranches.map((b) => {
        const props = b.properties ?? {};
        const merged = mergeAllOfProperties(b, root) ?? {};
        return { ...merged, ...(props as Record<string, JsonSchema>) };
      });

      // For each key, check if ANY candidate marks it as outsider
      const walked: Record<string, unknown> = {};
      const outsiderFields: string[] = [];

      for (const [key, v] of Object.entries(value)) {
        // Collect schemas from all candidates
        const schemas: JsonSchema[] = [];
        let anyOutsider = false;

        for (const candidate of candidates) {
          const schema = candidate[key];
          if (schema) {
            schemas.push(schema);
            if (isOutsider(schema, root)) anyOutsider = true;
          }
        }

        if (!schemas.length) {
          // Key not in any candidate: treat as outsider (fail-closed)
          walked[key] = v;
          outsiderFields.push(key);
        } else if (anyOutsider) {
          // At least one candidate marks it outsider
          walked[key] = v;
          outsiderFields.push(key);
        } else {
          // Recurse with merged schema
          const mergedSchema = schemas.length === 1 ? schemas[0]! : { anyOf: schemas };
          walked[key] = walk(v, mergedSchema, root);
        }
      }

      return outsiderFields.length > 0 ? asUntrustedData(walked, outsiderFields, true) : walked;
    } else {
      // Scalar union: if isOutsider of the whole union, throw
      if (isOutsider(node, root)) {
        throw new OutsiderFramingError('primitive value marked outsider cannot be framed (no parent object)');
      }
      return value;
    }
  }

  // Handle arrays with prefixItems (tuples)
  if (Array.isArray(value)) {
    // If the array schema itself is outsider, it can't be walked element by element
    // (elements aren't individually marked, the whole array is)
    if (isOutsider(node, root)) {
      throw new OutsiderFramingError('array marked outsider cannot be framed (no parent object)');
    }

    const { prefix, rest } = arrayShape(n);
    // Array must have items or prefixItems
    if (prefix.length === 0 && !rest) throw new OutsiderFramingError('array value with schema lacking items or prefixItems');
    return value.map((v, i) => {
      const itemSchema = prefix[i] ?? rest;
      if (!itemSchema) throw new OutsiderFramingError(`no schema for tuple element ${i}`);
      return walk(v, itemSchema, root);
    });
  }

  // If this is a scalar and the schema is outsider, throw
  if (!isPlainObject(value)) {
    if (isOutsider(node, root)) {
      throw new OutsiderFramingError('primitive value marked outsider cannot be framed (no parent object)');
    }
    return value;
  }

  // Handle objects with properties
  const props = mergeAllOfProperties(n, root);
  if (props !== undefined) {
    const walked: Record<string, unknown> = {};
    const outsiderFields: string[] = [];
    for (const [key, v] of Object.entries(value)) {
      const prop = props[key];
      if (!prop) {
        // Key not declared: treat as outsider (fail-closed)
        walked[key] = v;
        outsiderFields.push(key);
        continue;
      }
      if (isOutsider(prop, root)) { walked[key] = v; outsiderFields.push(key); continue; }
      walked[key] = walk(v, prop, root);
    }
    return outsiderFields.length > 0 ? asUntrustedData(walked, outsiderFields, true) : walked;
  }

  // Handle records (additionalProperties)
  if (n.additionalProperties && typeof n.additionalProperties === 'object') {
    const valueSchema = n.additionalProperties as JsonSchema;
    if (isOutsider(valueSchema, root)) return asUntrustedData(value, Object.keys(value), true);
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, valueSchema, root)]));
  }

  // No rule for this node
  throw new OutsiderFramingError('no rule to walk this schema (missing properties, allOf, additionalProperties, items, prefixItems, anyOf, oneOf)');
}

/**
 * The value as an unattended turn may read it: every field its schema marks
 * `outsider: true` (or an array of such) leaves its object and rides in that
 * object's one untrusted-data block (R99) — the same shape `asUntrustedData`
 * produces, so legacy and native tools read alike.
 *
 * Throws OutsiderFramingError if the root schema marks the entire value as outsider
 * or if the schema is not interpretable.
 */
export function frameOutsider(value: unknown, schema: JsonSchema | null): unknown {
  if (!schema) return value;
  // Check if the root schema is marked outsider
  if (isOutsider(schema, schema)) {
    throw new OutsiderFramingError('the entire output is marked outsider');
  }
  return walk(value, schema, schema);
}
