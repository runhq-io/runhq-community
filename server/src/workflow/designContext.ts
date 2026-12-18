/**
 * designContext — design-time environment grounding for the conversational
 * design loop (template-editor surface).
 *
 * A live E2E run ("write daily blog posts to wordpress", QuickTask
 * design loop) surfaced two recurring failure classes, both caused by the
 * design agent being blind to the project it designs for:
 *
 *   1. INVENTED SECRET NAMES. The prompt tells the agent to reference
 *      `{{secret.NAME}}`, but it never sees which Secret Variables already
 *      exist — so it invented `WP_HOST`/`WP_USER`/`WP_APP_PASSWORD` while the
 *      project's `.env` already held `WP_USERNAME`/`WP_PASSWORD`/
 *      `WP_BASIC_AUTH` with the exact values. The built graph would fail at
 *      run time on unresolved secrets, and the user was told to re-add
 *      credentials they had already stored.
 *
 *   2. GUESSED PROJECT PATHS. The agent hardcoded
 *      `PROJECT_DIR="/app/data/home/project"` (the generic example path from
 *      the baseline prompt) while the job's project folder was
 *      `/app/data/home/game-engine` — the exploration step would have listed
 *      an empty directory.
 *
 * Both are grounding gaps, fixed by disclosing the REAL environment (project
 * name, folder, existing secret NAMES — never values) in an
 * `<environment_context>` prompt block, plus a post-apply `modify_workflow`
 * warning when a referenced secret does not exist (see
 * `findUnknownSecretRefs` + modifyWorkflowTool).
 *
 * Pure module: no service dependencies, directly unit-testable.
 */

import type { WorkflowDefinition, WorkflowNode } from '@runhq/server-protocol';
import { NODE_OUTPUT_SCHEMAS, triggerOutputForKind } from '@runhq/server-protocol';

/** Matches inline secret references: `{{secret.NAME}}` (whitespace-tolerant). */
const SECRET_REF_RE = /\{\{\s*secret\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
/** Matches the basicAuth helper: `{{basicAuth.USER_SECRET.PASS_SECRET}}` — both
 *  segments are Secret Variable NAMES, so they count toward secret validation. */
const BASIC_AUTH_REF_RE = /\{\{\s*basicAuth\.([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
/** Any `{{path}}` reference (same grammar as the engine's templating PLACEHOLDER). */
const ANY_REF_RE = /\{\{\s*([\w$][\w$.]*)\s*\}\}/g;
/** A reference root that names another node (vs a well-known namespace like
 *  secret/$job/$date/$now/$trigger/memory/basicAuth). Node ids are minted as
 *  `wnode_…` / `trigger_…`. */
const NODE_ID_RE = /^(wnode_|trigger_)/;

/**
 * Node-data fields whose VALUE is an ARRAY of secret NAMES: the terminal
 * node's `secrets` allowlist (which project Secret Variables that terminal may
 * access). Each entry counts toward unknown-secret validation just like an
 * inline `{{secret.NAME}}` reference.
 */
const SECRET_NAME_ARRAY_FIELDS = ['secrets'] as const;

export interface DesignEnvironmentInfo {
  projectName?: string | undefined;
  projectFolder?: string | undefined;
  /** Existing Secret Variable NAMES (values must never be passed here). */
  secretNames: readonly string[];
  /**
   * Whether a secrets store is wired for this surface (i.e. `set_secret` is
   * available and the names list is authoritative). When false the secrets
   * section is omitted entirely rather than claiming "no secrets exist".
   */
  secretsAvailable: boolean;
  /**
   * Existing cross-run memory namespaces for this agent (name + entry count).
   * Lets the design agent reference/extend memory the agent already keeps
   * (e.g. an existing "posted" history) instead of inventing a parallel one.
   * Omitted/empty → the memory section is left out entirely.
   */
  memoryNamespaces?: ReadonlyArray<{ namespace: string; count: number }>;
}

/**
 * Collect every secret NAME the definition references — inline
 * `{{secret.NAME}}` occurrences anywhere in node data, plus the terminal
 * node's `secrets` allowlist. Deduped,
 * sorted, declaration order not preserved (callers only need membership).
 */
export function extractSecretRefs(def: Pick<WorkflowDefinition, 'nodes'>): string[] {
  const names = new Set<string>();
  for (const node of def.nodes ?? []) {
    const data = (node as { data?: Record<string, unknown> }).data;
    if (!data) continue;
    let serialized: string;
    try {
      serialized = JSON.stringify(data);
    } catch {
      continue; // cyclic/unserializable node data — nothing to scan
    }
    for (const match of serialized.matchAll(SECRET_REF_RE)) {
      names.add(match[1]!);
    }
    // basicAuth.USER.PASS references two secret NAMES — validate both exist.
    for (const match of serialized.matchAll(BASIC_AUTH_REF_RE)) {
      names.add(match[1]!);
      names.add(match[2]!);
    }
    for (const field of SECRET_NAME_ARRAY_FIELDS) {
      const v = data[field];
      if (Array.isArray(v)) {
        for (const entry of v) {
          if (typeof entry === 'string' && entry.trim()) names.add(entry.trim());
        }
      }
    }
  }
  return Array.from(names).sort();
}

/**
 * Referenced secret names with no matching Secret Variable. The comparison is
 * exact (names are canonically UPPER_SNAKE_CASE on both sides).
 */
export function findUnknownSecretRefs(
  def: Pick<WorkflowDefinition, 'nodes'>,
  knownNames: readonly string[],
): string[] {
  const known = new Set(knownNames);
  return extractSecretRefs(def).filter(name => !known.has(name));
}

/** A cross-node reference that won't resolve at run time. */
export interface UnresolvedNodeRef {
  /** Full reference path as written, e.g. `wnode_x.output.id`. */
  ref: string;
  /** The node whose data contains this reference. */
  onNode: string;
  /** Human-readable explanation of why it won't resolve. */
  problem: string;
  /** When the node exists but the field is wrong: its real output field names. */
  available?: string[];
}

/**
 * Resolve a node's output field names + whether its shape is dynamic.
 * Agentic nodes (any node with non-empty `instructions`) run an agent loop that
 * `provide_output`s arbitrary fields, so their field set is unknowable here —
 * mirrors the inspector validator (availableVariables.ts) so design-time and
 * inspector agree.
 */
function nodeOutputFields(node: WorkflowNode): { fields: string[]; dynamic: boolean } | null {
  if (node.type === 'trigger') {
    const s = triggerOutputForKind((node.data as { kind: 'job-started' | 'cron' | 'webhook' | 'widget-message' | 'chat-message' }).kind);
    return { fields: s.fields.map(f => f.name), dynamic: !!s.allowsDynamicFields };
  }
  const base = NODE_OUTPUT_SCHEMAS[node.type];
  if (!base) return null;
  const instr = (node.data as { instructions?: string }).instructions;
  const dynamic = !!base.allowsDynamicFields || (typeof instr === 'string' && instr.trim().length > 0);
  return { fields: base.fields.map(f => f.name), dynamic };
}

/**
 * Find cross-node `{{<nodeId>.<field>}}` references that will fail at run time:
 *   - the referenced node id does not exist (the live failure that motivated
 *     this — the agent wrote `{{wnode_publish.body.id}}` / `{{wnode_explore.title}}`
 *     using friendly nicknames instead of the real generated ids), or
 *   - the node exists but the first field segment isn't in its output schema
 *     (the agent wrote `{{<httpNode>.output.id}}` — http exposes `.body`, so the
 *     real path is `.body.id`).
 *
 * Only validates references whose root is a NODE id (`wnode_…`/`trigger_…`);
 * well-known namespaces (`secret`/`memory`/`$job`/`$date`/`$now`/`$trigger`/
 * `basicAuth`) are skipped. Agentic nodes' dynamic fields are not flagged.
 * Advisory only — like findUnknownSecretRefs, it never blocks an apply.
 */
export function findUnresolvedNodeRefs(def: Pick<WorkflowDefinition, 'nodes'>): UnresolvedNodeRef[] {
  const nodes = def.nodes ?? [];
  const byId = new Map(nodes.map(n => [n.id, n]));
  const out: UnresolvedNodeRef[] = [];
  for (const node of nodes) {
    const data = (node as { data?: Record<string, unknown> }).data;
    if (!data) continue;
    let serialized: string;
    try { serialized = JSON.stringify(data); } catch { continue; }
    const seen = new Set<string>();
    for (const m of serialized.matchAll(ANY_REF_RE)) {
      const path = m[1]!;
      if (seen.has(path)) continue;
      seen.add(path);
      const parts = path.split('.');
      const root = parts[0]!;
      if (!NODE_ID_RE.test(root)) continue; // well-known namespace, not a node ref
      const target = byId.get(root);
      if (!target) {
        out.push({ ref: path, onNode: node.id, problem: `references node "${root}", which does not exist in the graph` });
        continue;
      }
      const field = parts[1];
      if (!field) continue; // bare {{node}} — unusual, skip
      const schema = nodeOutputFields(target);
      if (!schema || schema.dynamic) continue; // dynamic/agentic — fields unknowable
      if (!schema.fields.includes(field)) {
        out.push({
          ref: path,
          onNode: node.id,
          problem: `"${root}" is a ${target.type} node, which has no output field "${field}"`,
          available: schema.fields,
        });
      }
    }
  }
  return out;
}

/**
 * Render the `<environment_context>` block body for the design loop's system
 * prompt. Returns '' when there is nothing to disclose (no project resolved
 * and no secrets surface) so callers can omit the block entirely.
 */
export function buildDesignEnvironmentContext(info: DesignEnvironmentInfo): string {
  const parts: string[] = [];

  if (info.projectFolder || info.projectName) {
    const name = info.projectName ? `"${info.projectName}"` : '(unnamed)';
    const folderLine = info.projectFolder
      ? `Project ${name} — folder: ${info.projectFolder}`
      : `Project ${name} (no folder configured)`;
    parts.push(
      folderLine,
      info.projectFolder
        ? 'This folder is the project the user is talking about. Terminal nodes that work on "the project"/"the codebase" must run THERE: set the node\'s `cwd` to this exact path (or `cd` into it). NEVER guess paths like /app/data/home/project.'
        : '',
    );
  }

  if (info.secretsAvailable) {
    if (info.secretNames.length > 0) {
      parts.push(
        `Existing Secret Variables in this project (NAMES only — values are hidden and resolve at run time): ${[...info.secretNames].sort().join(', ')}`,
        'When a node needs a credential these already cover, reference the EXISTING name (e.g. `{{secret.' +
          [...info.secretNames].sort()[0] +
          '}}`). Introduce a NEW name only when no existing secret is the same credential.',
        // Secrets are deny-by-default (see scopeSecrets in executors/terminal.ts):
        // a terminal only receives what it lists. A graph that forgets this does
        // not leak — it fails with an unbound $VAR — so state the requirement.
        'A terminal node receives ONLY the secrets it lists in its `secrets` array — nothing else is in its shell. ' +
          'Any terminal that uses a credential (as `{{secret.NAME}}` or as `$NAME` inside its command or instructions) MUST list that name in `secrets`. ' +
          'List only what that node actually needs — do NOT list every project secret on every node.',
      );
    } else {
      parts.push('No Secret Variables exist in this project yet.');
    }
  }

  if (info.memoryNamespaces && info.memoryNamespaces.length > 0) {
    const list = [...info.memoryNamespaces]
      .sort((a, b) => a.namespace.localeCompare(b.namespace))
      .map(n => `${n.namespace} (${n.count})`)
      .join(', ');
    parts.push(
      `Existing cross-run memory namespaces (durable facts this agent kept from past runs; read with memory_get/memory_list, extend with memory_set): ${list}`,
    );
  }

  return parts.filter(Boolean).join('\n');
}
