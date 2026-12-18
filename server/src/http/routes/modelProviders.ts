/**
 * The owner's model providers and coder gateways, over HTTP.
 * Owner and administrators only: these
 * decide where the workspace's prompts — its tickets, its code — are sent,
 * and on whose account.
 *
 *   GET    /server-ai/providers               providers (never a key), the role mapping, the state
 *   POST   /server-ai/providers               add one; it is tested at once unless `test: false`
 *   PATCH  /server-ai/providers/:id           edit (`apiKey`: string sets, null clears, absent keeps)
 *   DELETE /server-ai/providers/:id           remove it, its key, and the roles mapped to it
 *   POST   /server-ai/providers/:id/test      probe a model (`{ model? }`); the result is kept
 *   PUT    /server-ai/roles                   the whole role mapping
 *   GET    /projects/:projectId/coder-gateway the project's coder gateways (never a token)
 *   PUT    /projects/:projectId/coder-gateway set or remove either side
 *   DELETE /projects/:projectId/coder-gateway remove both
 *
 * A key or token is accepted on a write and never sent back: a view says only
 * whether one is set.
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { ModelRoleMapping, ModelProvidersResponse, ServerAiStatus } from '@runhq/server-protocol';
import { ModelProviderConfigError, type ConfiguredModels } from '../../services/modelProvider/byo/ConfiguredModels.js';
import { SERVER_AI_ROLES } from '../../services/modelProvider/byo/ModelProviderConfigStore.js';
import type { CoderGateways } from '../../services/coderGateway/CoderGateways.js';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';

export interface ModelProviderRouteDeps {
  config: RouteDeps['config'];
  roleService: RouteDeps['roleService'];
  models: ConfiguredModels;
  /** The router's state (`ModelRouter.status`), returned with the list so a client sees the effect of an edit. */
  status: () => ServerAiStatus;
  /** Null: this server offers no per-project coder gateway. */
  gateways?: CoderGateways | null;
  /** Whether a project exists (a gateway for one that does not is refused). */
  projectExists?: (projectId: string) => boolean;
}

const MODES = ['json_schema', 'tool', 'json_mode'] as const;

const capabilitiesSchema = z.object({
  toolCalling: z.boolean().nullable().optional(),
  structuredOutput: z.array(z.enum(MODES)).nullable().optional(),
  contextTokens: z.number().int().positive().nullable().optional(),
}).strict();

const modelSchema = z.object({ id: z.string(), declared: capabilitiesSchema.optional() }).strict();

const addSchema = z.object({
  kind: z.enum(['anthropic-key', 'openai-compatible', 'gemini']),
  name: z.string(),
  baseUrl: z.string().nullable().optional(),
  apiKey: z.string().nullable().optional(),
  models: z.array(modelSchema).min(1),
  /** Test the first model straight away (default). */
  test: z.boolean().optional(),
}).strict();

const patchSchema = z.object({
  name: z.string().optional(),
  baseUrl: z.string().nullable().optional(),
  apiKey: z.string().nullable().optional(),
  models: z.array(modelSchema).min(1).optional(),
  test: z.boolean().optional(),
}).strict();

const targetSchema = z.object({ providerId: z.string().min(1), model: z.string().min(1) }).strict();

const rolesSchema = z.object({
  default: targetSchema.nullable(),
  roles: z.object(Object.fromEntries(SERVER_AI_ROLES.map((r) => [r, targetSchema.optional()])) as Record<string, z.ZodOptional<typeof targetSchema>>).strict(),
}).strict();

const testSchema = z.object({ model: z.string().optional() }).strict();

const gatewaySchema = z.object({
  claude: z.object({ baseUrl: z.string(), authToken: z.string().optional(), model: z.string().nullable().optional() }).strict().nullable().optional(),
  codex: z.object({ baseUrl: z.string(), apiKey: z.string().nullable().optional(), model: z.string() }).strict().nullable().optional(),
}).strict();

type Ctx = Context<{ Variables: Variables }>;

/** Drop `undefined` keys, so "absent" stays absent (zod keeps them as explicit undefined under exactOptionalPropertyTypes). */
function defined<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}

export function registerModelProviderRoutes(app: Hono<{ Variables: Variables }>, deps: ModelProviderRouteDeps): void {
  const { requireServerPermission } = createPermissionHelpers(deps.config, deps.roleService);

  /** The refusal for someone who is neither the owner nor an administrator, else null. */
  const denied = (c: Ctx): Response | null => {
    const err = requireServerPermission(c, 'administrator');
    return err ? c.json({ success: false, error: err }, 403) : null;
  };

  const body = async <S extends z.ZodTypeAny>(c: Ctx, schema: S): Promise<{ ok: true; data: z.infer<S> } | { ok: false; res: Response }> => {
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (parsed.success) return { ok: true, data: parsed.data };
    return { ok: false, res: c.json({ success: false, error: parsed.error.errors.map((e) => `${e.path.join('.') || 'body'}: ${e.message}`).join('; ') }, 400) };
  };

  /** A config refusal as its own status; anything else is the server's fault and propagates. */
  const fail = (c: Ctx, err: unknown): Response => {
    if (err instanceof ModelProviderConfigError) return c.json({ success: false, error: err.message }, err.status);
    throw err;
  };

  const listing = (): ModelProvidersResponse => ({ providers: deps.models.list(), mapping: deps.models.mapping(), status: deps.status() });

  app.get('/server-ai/providers', (c) => {
    const no = denied(c);
    if (no) return no;
    return c.json({ success: true, data: listing() });
  });

  app.post('/server-ai/providers', async (c) => {
    const no = denied(c);
    if (no) return no;
    const parsed = await body(c, addSchema);
    if (!parsed.ok) return parsed.res;
    const { test, ...input } = parsed.data;
    try {
      const provider = deps.models.add({ ...defined(input), models: input.models.map((m) => defined({ id: m.id, declared: m.declared ? defined(m.declared) : undefined })) });
      const result = test === false ? null : await deps.models.test(provider.id, undefined, c.req.raw.signal);
      return c.json({ success: true, data: { provider: deps.models.get(provider.id), test: result, status: deps.status() } }, 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.patch('/server-ai/providers/:id', async (c) => {
    const no = denied(c);
    if (no) return no;
    const parsed = await body(c, patchSchema);
    if (!parsed.ok) return parsed.res;
    const { test, models, ...rest } = parsed.data;
    const id = c.req.param('id');
    try {
      const updated = deps.models.update(id, {
        ...defined(rest),
        ...(models ? { models: models.map((m) => defined({ id: m.id, declared: m.declared ? defined(m.declared) : undefined })) } : {}),
      });
      // An edit that cleared what was measured (another endpoint, another key) is tested again unless told not to.
      const retest = test === true || (test !== false && updated.lastTest === null);
      const result = retest ? await deps.models.test(id, undefined, c.req.raw.signal) : null;
      return c.json({ success: true, data: { provider: deps.models.get(id), test: result, status: deps.status() } });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete('/server-ai/providers/:id', (c) => {
    const no = denied(c);
    if (no) return no;
    try {
      deps.models.remove(c.req.param('id'));
      return c.json({ success: true, data: listing() });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.post('/server-ai/providers/:id/test', async (c) => {
    const no = denied(c);
    if (no) return no;
    const parsed = await body(c, testSchema);
    if (!parsed.ok) return parsed.res;
    const id = c.req.param('id');
    try {
      const result = await deps.models.test(id, parsed.data.model, c.req.raw.signal);
      return c.json({ success: true, data: { provider: deps.models.get(id), test: result, status: deps.status() } });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.put('/server-ai/roles', async (c) => {
    const no = denied(c);
    if (no) return no;
    const parsed = await body(c, rolesSchema);
    if (!parsed.ok) return parsed.res;
    try {
      deps.models.setMapping({ default: parsed.data.default, roles: defined(parsed.data.roles) } as ModelRoleMapping);
      return c.json({ success: true, data: listing() });
    } catch (err) {
      return fail(c, err);
    }
  });

  // ── Per-project coder gateways ──────────────────────────────────────────

  const gatewayRoute = (c: Ctx): { gateways: CoderGateways; projectId: string } | Response => {
    const no = denied(c);
    if (no) return no;
    if (!deps.gateways) return c.json({ success: false, error: 'Coder gateways are not available on this server' }, 503);
    const projectId = c.req.param('projectId')!;
    if (deps.projectExists && !deps.projectExists(projectId)) return c.json({ success: false, error: 'Project not found' }, 404);
    return { gateways: deps.gateways, projectId };
  };

  app.get('/projects/:projectId/coder-gateway', (c) => {
    const r = gatewayRoute(c);
    if (r instanceof Response) return r;
    return c.json({ success: true, data: r.gateways.view(r.projectId) });
  });

  app.put('/projects/:projectId/coder-gateway', async (c) => {
    const r = gatewayRoute(c);
    if (r instanceof Response) return r;
    const parsed = await body(c, gatewaySchema);
    if (!parsed.ok) return parsed.res;
    const { claude, codex } = parsed.data;
    try {
      const view = r.gateways.set(r.projectId, {
        ...(claude === undefined ? {} : { claude: claude === null ? null : defined(claude) }),
        ...(codex === undefined ? {} : { codex: codex === null ? null : defined(codex) }),
      });
      return c.json({ success: true, data: view });
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete('/projects/:projectId/coder-gateway', (c) => {
    const r = gatewayRoute(c);
    if (r instanceof Response) return r;
    r.gateways.clear(r.projectId);
    return c.json({ success: true, data: r.gateways.view(r.projectId) });
  });
}
