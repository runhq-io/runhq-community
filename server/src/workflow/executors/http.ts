import type { WorkflowNode } from '@runhq/server-protocol';
import type { NodeExecutor, ExecutionContext } from './base.js';
import { resolveString, resolveValue } from '../templating.js';
import { memoryTemplateValue } from '../memoryTools.js';
import { resolveAndAssertExternal, type SsrfOptions } from '../security/ssrf.js';
import type { AgentChatPoster } from '../claudeTypes.js';
import type { WorkflowEngine } from '../engine.js';
import type { WorkflowService } from '../service.js';
import {
  assertAgenticLoopCompleted,
  buildAgenticRunArgs,
  buildProvideOutputTool,
  withProvidedOutput,
  resolveAgenticInstructions,
  buildAgenticArgResolver,
  PROVIDE_OUTPUT_INSTRUCTION,
  type AgenticArgResolver,
  type NodeOutputCapture,
} from './agenticBase.js';
import type { AdditionalTool, AgentRunStarter } from '../../agent/types.js';
import type { Tool, ToolResult } from '@runhq/server-runtime';
import type { AgentResolver } from './terminal.js';
import type { Config } from '../../config.js';

const MAX_REDIRECTS = 3;

/**
 * Replace `${NAME}` placeholders in a header value with `process.env[NAME]`,
 * but ONLY when NAME appears in the allowlist. Names not in the allowlist
 * are left as the literal `${NAME}` text — preventing silent leakage of
 * arbitrary process.env state into outbound HTTP requests.
 *
 * NAME must match `[A-Z_][A-Z0-9_]*` (POSIX env-var convention). If the
 * env var is unset, the placeholder is also left literal.
 *
 * This runs AFTER the regular `[[NODE_ID.field]]` templating, in the http
 * executor only — it is intentionally NOT a global templating feature.
 */
function substituteSecrets(value: string, allowlist: readonly string[]): string {
  if (allowlist.length === 0) return value;
  return value.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (match, name) => {
    if (!allowlist.includes(name)) return match;
    const v = process.env[name];
    return v ?? match;
  });
}

type HttpNode = Extract<WorkflowNode, { type: 'http' }>;

/**
 * Headers that must not be forwarded to a different origin on redirect.
 * Sending Authorization or Cookie to an attacker-controlled redirect target
 * would leak credentials — this mirrors the browser's Fetch spec §4.4 behavior.
 */
const SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'proxy-authorization',
]);

function stripSensitiveHeaders(
  headers: Record<string, string>,
  extra: Set<string> = new Set(),
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (!SENSITIVE_HEADERS.has(lower) && !extra.has(lower)) out[k] = v;
  }
  return out;
}

export interface HttpNodeExecutorDeps extends SsrfOptions {
  /** Required for agentic mode (non-empty `instructions`). */
  runAgent?: AgentRunStarter;
  /** Required for agentic mode — resolves the AgentLike for the run. */
  resolveAgent?: AgentResolver;
  /**
   * Optional engine reference — when provided, agentic-mode loops register
   * themselves so mid-run chat messages can be injected into the conversation.
   */
  engine?: WorkflowEngine;
  /**
   * Optional workflow service — when provided alongside the engine, agentic
   * loops expose the `modify_workflow` tool.
   */
  workflowService?: WorkflowService;
  /**
   * Optional chat poster — forwarded to AgentRun for the agent's reply,
   * and to the universal modify_workflow handler for destructive-op
   * confirmation prompts.
   */
  chatPoster?: AgentChatPoster;
  /** Typed destructive-op approval store — forwarded to AgentRun for modify_workflow gating. */
  approvalStore?: import('../destructiveOpApproval.js').PendingApprovalStore;
  /**
   * Optional server config — used to read `workflowSecretsAllowlist` for
   * `${VAR}` substitution in outbound header values. When absent (or empty
   * allowlist), no substitution occurs and `${NAME}` placeholders are sent
   * verbatim.
   */
  config?: Pick<Config, 'workflowSecretsAllowlist'>;
}

export class HttpNodeExecutor implements NodeExecutor<HttpNode> {
  readonly type = 'http' as const;

  private ssrfOpts: SsrfOptions;

  constructor(
    /**
     * Deps object containing optional SSRF options and optional callClaude.
     * Tests inject a fake `lookupFn` here to avoid real DNS in unit tests.
     * Production code passes `{ callClaude }` (uses real DNS).
     */
    private deps: HttpNodeExecutorDeps = {},
  ) {
    // Extract SSRF-relevant fields from deps so they can be forwarded cleanly.
    const { runAgent: _unused1, resolveAgent: _unused2, engine: _engineUnused, workflowService: _wsUnused, chatPoster: _cpUnused, config: _configUnused, approvalStore: _approvalUnused, ...ssrfOpts } = deps;
    this.ssrfOpts = ssrfOpts;
  }

  async execute(node: HttpNode, exec: ExecutionContext): Promise<unknown> {
    const instructions = resolveAgenticInstructions(((node.data as any).instructions ?? '').trim(), exec);
    if (instructions && this.deps.runAgent) {
      return this.executeAgentic(node, exec, instructions);
    }
    return this.executeDeterministic(node, exec);
  }

  // ---------------------------------------------------------------------------
  // Deterministic mode: execute the configured HTTP request directly.
  // ---------------------------------------------------------------------------

  private async executeDeterministic(node: HttpNode, exec: ExecutionContext): Promise<unknown> {
    // Merged template context: standard execution context + project Secret
    // Variables, exposed as `{{secret.NAME}}`. The `secret` key is added
    // LOCALLY here and intentionally NOT written onto `exec.ctx` — secrets
    // must never land in persisted run state.
    const templateCtx = { ...exec.ctx, secret: exec.secrets ?? {}, memory: memoryTemplateValue(exec) };

    // Resolve URL via templating (with secret context), then SSRF-validate.
    const resolvedUrl = resolveString(node.data.url, templateCtx);
    let currentTarget = await resolveAndAssertExternal(resolvedUrl, this.ssrfOpts);

    // Resolve headers (each value must be a string). After regular templating,
    // also substitute `${NAME}` placeholders from the secrets allowlist so
    // agent-emitted `Authorization: Bearer ${OPENAI_API_KEY}` literals resolve
    // at runtime. Substitution is opt-in per env-var name; non-allowlisted
    // names are left literal.
    const allowlist = this.deps.config?.workflowSecretsAllowlist ?? [];
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(node.data.headers ?? {})) {
      const templated = resolveString(v, templateCtx);
      headers[k] = substituteSecrets(templated, allowlist);
    }

    // Resolve body. If body is object/array, walk it via resolveValue (which preserves
    // structure but substitutes nested {{}} placeholders).
    const resolvedBody = node.data.body !== undefined
      ? resolveBodyDeep(node.data.body, templateCtx)
      : undefined;

    let currentInit: RequestInit = {
      method: node.data.method,
      headers,
      redirect: 'manual',
      signal: exec.signal,
    };

    if (resolvedBody !== undefined) {
      if (typeof resolvedBody === 'string') {
        currentInit.body = resolvedBody;
        // Don't override caller's content-type for string bodies.
      } else {
        currentInit.body = JSON.stringify(resolvedBody);
        if (!hasHeaderCaseInsensitive(headers, 'content-type')) {
          headers['content-type'] = 'application/json';
        }
      }
    }

    let res = await fetch(currentTarget.toString(), currentInit);
    let hops = 0;

    while ([301, 302, 303, 307, 308].includes(res.status) && hops < MAX_REDIRECTS) {
      const loc = res.headers.get('location');
      if (!loc) break;
      const nextUrl = new URL(loc, currentTarget).toString();
      // SSRF-validate redirect target (including DNS resolution).
      const nextTarget = await resolveAndAssertExternal(nextUrl, this.ssrfOpts);

      // Cross-origin redirect: strip credentials so they can't be exfiltrated to a
      // different host. This mirrors the browser's Fetch spec §4.4 "HTTP-redirect fetch".
      if (nextTarget.origin !== currentTarget.origin) {
        const strippedHeaders = stripSensitiveHeaders(
          currentInit.headers as Record<string, string>,
        );

        // Per RFC 7231 §6.4: 303 always converts to GET (no body).
        // 301/302 historical practice also converts to GET (browser compat).
        // 307/308 preserve method+body, but we still strip credentials cross-origin.
        const isMutating = res.status === 301 || res.status === 302 || res.status === 303;
        currentInit = {
          ...currentInit,
          headers: strippedHeaders,
          ...(isMutating ? { method: 'GET', body: undefined } : {}),
        };
      }

      currentTarget = nextTarget;
      res = await fetch(currentTarget.toString(), currentInit);
      hops++;
    }

    const respHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => { respHeaders[k] = v; });
    // Read the body exactly once. The same `text` is reused for both the
    // executor's return value and the `workflow.executor.stderr` event chunk
    // below — calling `res.text()`/`.json()` twice on a fetch Response
    // throws "Body has already been read".
    const text = await res.text();

    // Surface non-2xx responses as a structured stderr event so control-room
    // UIs and the run-events store have a first-class signal for HTTP failures
    // (mirrors how the terminal executor emits stderr chunks).
    if (!res.ok) {
      exec.emitEvent?.({
        type: 'workflow.executor.stderr',
        runId: exec.runId,
        nodeId: node.id,
        chunk: `HTTP ${res.status} ${res.statusText}\n${text}`,
        occurredAt: Date.now(),
      });

      // A 4xx/5xx is a real failure (a rejected POST, a bad API call). By default
      // we THROW so the node FAILS — which is what lets the RepairRunner react and
      // self-heal. Previously a non-2xx was silently treated as a successful step,
      // so the engine (and repair) were blind to it: a Discord POST that returned
      // 400 "Cannot send an empty message" still "completed", and the agent could
      // not self-correct without a human nudge. Graphs that intentionally branch
      // on status (e.g. 404 → create) opt out with `data.failOnHttpError: false`,
      // in which case the node returns `{status, headers, body}` for inspection.
      // Only 4xx/5xx are failures — a 3xx that survived the redirect cap is
      // returned as-is (the redirect handler already stopped following).
      if (res.status >= 400 && node.data.failOnHttpError !== false) {
        throw new Error(
          `http: ${node.data.method} ${resolvedUrl} → HTTP ${res.status} ${res.statusText}: ${text.slice(0, 300)}`,
        );
      }
    }

    let parsed: unknown = text;
    if (respHeaders['content-type']?.includes('application/json')) {
      try { parsed = JSON.parse(text); } catch { /* leave as text */ }
    }

    return { status: res.status, headers: respHeaders, body: parsed };
  }

  // ---------------------------------------------------------------------------
  // Agentic mode: AgentRun with node-scoped http_request tool + auto-injected
  // route() and universal modify_workflow.
  // ---------------------------------------------------------------------------

  private async executeAgentic(
    node: HttpNode,
    exec: ExecutionContext,
    instructions: string,
  ): Promise<unknown> {
    if (!this.deps.runAgent) throw new Error('http: runAgent not wired (agentic mode requires AgentRun)');
    if (!this.deps.resolveAgent) throw new Error('http: resolveAgent not wired');

    const agent = this.deps.resolveAgent(exec.jobId, exec.agentId);
    if (!agent) {
      throw new Error(`http: agent ${exec.agentId ?? '(null)'} not found for job ${exec.jobId}`);
    }

    // Same secret surface the deterministic path has: the agent references
    // `{{secret.NAME}}` in http_request args and the TOOL HANDLER substitutes
    // the real value server-side at request time — values never enter the
    // model conversation. Mirrors the terminal node's pattern (secrets
    // exported as env vars + names disclosed in instructions). Without this,
    // an agentic http node had NO access to Secret Variables at all and
    // agents resorted to guessing credentials (observed live: an agent
    // brute-forcing `admin:admin` against a production-shaped WordPress).
    const secrets = exec.secrets ?? {};
    // Auto-capture the LAST http_request response so the agentic http node
    // exposes `.status` / `.body` downstream — exact shape parity with the
    // deterministic path, so `{{httpNode.body}}` resolves whether or not the
    // node ran agentically. `provide_output` remains available for the agent
    // to override/augment with named fields.
    const responseCapture: HttpResponseCapture = { value: null };
    const outputCapture: NodeOutputCapture = { value: null };
    const additionalTools: AdditionalTool[] = [
      buildHttpRequestTool(this.ssrfOpts, exec.signal, secrets, responseCapture, buildAgenticArgResolver(exec)),
      buildProvideOutputTool(outputCapture),
    ];

    const handle = await this.deps.runAgent(buildAgenticRunArgs({
      agent, node, exec,
      baseToolPolicyInclude: ['http_request'],
      nodeScopedTools: additionalTools,
      instructions: instructions + describeHttpSecrets(secrets) + PROVIDE_OUTPUT_INSTRUCTION,
      userMessage: 'Begin. Use http_request to gather what you need; call `route` when a path condition matches.',
      ...(this.deps.workflowService !== undefined ? { workflowService: this.deps.workflowService } : {}),
      ...(this.deps.engine !== undefined ? { engine: this.deps.engine } : {}),
      ...(this.deps.approvalStore !== undefined ? { approvalStore: this.deps.approvalStore } : {}),
      ...(this.deps.chatPoster !== undefined ? { chatPoster: this.deps.chatPoster } : {}),
    }));

    const result = await handle.result;
    assertAgenticLoopCompleted(result, 'http');

    return withProvidedOutput(
      {
        takenEdgeId: result.takenEdgeId,
        routeReason: result.routeReason ?? null,
        turns: 0,
        tokensConsumed: result.tokensConsumed,
        ...(result.fallback ? { fallback: result.fallback } : {}),
        ...(result.terminalFailure ? { terminalFailure: result.terminalFailure } : {}),
      },
      responseCapture.value ?? undefined,
      outputCapture.value,
    );
  }
}

// ---------------------------------------------------------------------------
// http_request tool — node-scoped, SSRF-validated.
// ---------------------------------------------------------------------------

/**
 * Disclose available Secret Variable NAMES to the node's agent (values stay
 * server-side). The http analogue of the terminal node's
 * `describeTerminalSecrets`.
 */
function describeHttpSecrets(secrets: Record<string, string>): string {
  const names = Object.keys(secrets);
  if (names.length === 0) return '';
  return (
    `\n\nProject Secret Variables are available to http_request — reference them as ` +
    `\`{{secret.NAME}}\` placeholders in the url, header values, or body and the real ` +
    `value is substituted server-side when the request is sent (e.g. the header ` +
    `\`"Authorization": "Basic {{secret.MY_BASIC_AUTH}}"\`). For HTTP Basic auth from a ` +
    `RAW username + password pair, use \`{{basicAuth.USER_SECRET.PASS_SECRET}}\` — it ` +
    `base64-encodes \`username:password\` at run time, so do NOT hand-encode base64 and ` +
    `do NOT send a raw "user:password" (e.g. \`"Authorization": "Basic {{basicAuth.WP_USERNAME.WP_PASSWORD}}"\`). ` +
    `Do NOT ask the user for the values and do NOT guess credentials:\n${names.map(n => `- {{secret.${n}}}`).join('\n')}`
  );
}

/** Substitute `{{secret.NAME}}` placeholders in a string from the secrets map. */
function substituteSecretPlaceholders(value: string, secrets: Record<string, string>): string {
  return value.replace(/\{\{\s*secret\.([A-Z_][A-Z0-9_]*)\s*\}\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(secrets, name) ? secrets[name]! : match,
  );
}

function substituteSecretsDeep(value: unknown, secrets: Record<string, string>): unknown {
  if (value == null) return value;
  if (typeof value === 'string') return substituteSecretPlaceholders(value, secrets);
  if (Array.isArray(value)) return value.map(v => substituteSecretsDeep(v, secrets));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = substituteSecretsDeep(v, secrets);
    }
    return out;
  }
  return value;
}

interface HttpResponseCapture {
  value: { status: number; body: unknown; headers: Record<string, string> } | null;
}

function buildHttpRequestTool(
  ssrfOpts: SsrfOptions,
  abortSignal: AbortSignal,
  secrets: Record<string, string> = {},
  responseCapture?: HttpResponseCapture,
  resolver?: AgenticArgResolver,
): AdditionalTool {
  const definition: Tool = {
    name: 'http_request',
    description:
      'Make an HTTP request. SSRF-validated against private/reserved IPs. ' +
      'Returns the response status code and body so you can evaluate the result. ' +
      'Reference project Secret Variables as `{{secret.NAME}}` in the url, headers, or body — ' +
      'the real value is substituted server-side and never shown to you.',
    input_schema: {
      type: 'object',
      properties: {
        method: {
          type: 'string',
          enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'],
          description: 'HTTP method.',
        },
        url: { type: 'string', description: 'Fully-qualified URL to call.' },
        headers: {
          type: 'object',
          description: 'Optional request headers as a key/value map.',
          additionalProperties: { type: 'string' },
        },
        body: { description: 'Optional request body. Objects are JSON-serialized automatically.' },
      },
      required: ['method', 'url'],
    },
  };

  // Resolve `{{...}}` references in an arg. When a resolver is wired (agentic
  // node run) it resolves node outputs + secrets + memory the same way
  // deterministic nodes do; the fallback keeps the secret-only substitution for
  // any caller that constructs the tool without a resolver (older fixtures).
  const resolveStr = (s: string): string => (resolver ? resolver.str(s) : substituteSecretPlaceholders(s, secrets));
  const resolveDeep = (v: unknown): unknown => (resolver ? resolver.deep(v) : substituteSecretsDeep(v, secrets));

  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    const method = String(input.method ?? 'GET').toUpperCase();
    let url: string;
    let headers: Record<string, string> = {};
    let body: unknown;
    try {
      url = resolveStr(String(input.url ?? ''));
      const rawHeaders: Record<string, string> = (input.headers as Record<string, string>) ?? {};
      for (const [k, v] of Object.entries(rawHeaders)) {
        headers[k] = resolveStr(String(v));
      }
      body = resolveDeep(input.body);
    } catch (err) {
      // An unresolved {{ref}} (e.g. a typo'd node id or a not-yet-run node) —
      // surface it to the agent as a tool error so it can correct the reference,
      // instead of sending the literal placeholder to the server.
      return { success: false, error: `http_request: ${err instanceof Error ? err.message : String(err)}` };
    }

    let target: URL;
    try {
      target = await resolveAndAssertExternal(url, ssrfOpts);
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }

    let currentInit: RequestInit = { method, headers, redirect: 'manual', signal: abortSignal };
    if (body !== undefined) {
      if (typeof body === 'string') {
        currentInit.body = body;
      } else {
        currentInit.body = JSON.stringify(body);
        if (!hasHeaderCaseInsensitive(headers, 'content-type')) {
          headers['content-type'] = 'application/json';
        }
      }
    }

    try {
      let currentTarget = target;
      let res = await fetch(currentTarget.toString(), currentInit);
      let hops = 0;

      while ([301, 302, 303, 307, 308].includes(res.status) && hops < MAX_REDIRECTS) {
        const loc = res.headers.get('location');
        if (!loc) break;
        const nextUrl = new URL(loc, currentTarget).toString();
        // SSRF-validate redirect target.
        let nextTarget: URL;
        try {
          nextTarget = await resolveAndAssertExternal(nextUrl, ssrfOpts);
        } catch (err) {
          return { success: false, error: err instanceof Error ? err.message : String(err) };
        }

        // Cross-origin redirect: strip sensitive headers (Authorization, Cookie,
        // etc.) so they cannot be exfiltrated to a different origin.
        if (nextTarget.origin !== currentTarget.origin) {
          const strippedHeaders = stripSensitiveHeaders(
            currentInit.headers as Record<string, string>,
          );
          const isMutating = res.status === 301 || res.status === 302 || res.status === 303;
          currentInit = {
            ...currentInit,
            headers: strippedHeaders,
            ...(isMutating ? { method: 'GET', body: undefined } : {}),
          };
        }

        currentTarget = nextTarget;
        res = await fetch(currentTarget.toString(), currentInit);
        hops++;
      }

      const text = await res.text().catch(() => '');

      // Expose this response to the executor so the node's downstream output
      // carries `.status` / `.body` (JSON-parsed when possible) — shape parity
      // with the deterministic http node. Last request wins.
      if (responseCapture) {
        const respHeaders: Record<string, string> = {};
        res.headers.forEach((v, k) => { respHeaders[k] = v; });
        let parsedBody: unknown = text;
        if (respHeaders['content-type']?.includes('application/json')) {
          try { parsedBody = JSON.parse(text); } catch { /* leave as text */ }
        }
        responseCapture.value = { status: res.status, body: parsedBody, headers: respHeaders };
      }

      const truncated = text.length > 2000 ? text.slice(0, 2000) + '\n...(truncated)' : text;
      return {
        success: true,
        output: `status=${res.status}\nbody:\n${truncated}`,
      };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  return { definition, handle };
}

function resolveBodyDeep(value: unknown, ctx: Record<string, unknown>): unknown {
  if (value == null) return value;
  if (typeof value === 'string') return resolveValue(value, ctx);
  if (Array.isArray(value)) return value.map(v => resolveBodyDeep(v, ctx));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveBodyDeep(v, ctx);
    }
    return out;
  }
  return value;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some(k => k.toLowerCase() === lower);
}
