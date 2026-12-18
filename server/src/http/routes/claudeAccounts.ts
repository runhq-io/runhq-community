/**
 * The Claude account pool (services/claudeAccounts) — Server settings ›
 * Claude accounts.
 *
 *   GET    /coders/claude/accounts                 the snapshot: accounts, usage, settings, sign-in in progress
 *   POST   /coders/claude/accounts/refresh         measure every account now
 *   PUT    /coders/claude/accounts/settings        { autoSwitch?, thresholdPercent? }
 *   POST   /coders/claude/accounts/:id/activate    make it the live account
 *   DELETE /coders/claude/accounts/:id             revoke its sign-in and forget it
 *   POST   /coders/claude/accounts/add/start       begin signing in another account
 *   POST   /coders/claude/accounts/add/code        { code } — what the sign-in page showed
 *   POST   /coders/claude/accounts/add/cancel
 *   POST   /coders/claude/accounts/runhq           add RunHQ pool and put every coder on it
 *   POST   /coders/claude/accounts/runhq/activate  back to the RunHQ pool, already added
 *   DELETE /coders/claude/accounts/runhq           take it off and revoke its token
 *
 * Gated on the server-level `manage_agent`, the permission that already signs
 * the workspace in to Claude (coderLogin.ts): choosing which account the live
 * sign-in is, is the same act — and so, where the sign-in is the owner's alone
 * (coderLogin.ownerSignInGate), is every route here but the two that only
 * read. No route ever answers with a credential — the
 * snapshot names accounts and their usage, nothing more.
 */
import { Hono, type Context } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import { ownerSignInGate } from './coderLogin.js';
import { ClaudeAccountPoolError } from '../../services/claudeAccounts/ClaudeAccountPool.js';
import { isClaudeAccountId } from '../../services/claudeAccounts/ClaudeAccountVault.js';
import { CliLockTimeoutError } from '../../services/claudeAccounts/cliLocks.js';
import { RunhqInferenceError } from '../../services/claudeAccounts/claudeGatewayKeys.js';

type Ctx = Context<{ Variables: Variables }>;

export function createClaudeAccountRoutes(deps: Pick<RouteDeps, 'config' | 'roleService' | 'claudeAccountPool' | 'runhqInference' | 'serverModel'>): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { requireServerPermission } = createPermissionHelpers(deps.config, deps.roleService);
  const pool = deps.claudeAccountPool;
  const runhq = deps.runhqInference;

  const refused = (c: Ctx): Response | null => {
    const denied = requireServerPermission(c, 'manage_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);
    if (!pool) return c.json({ success: false, error: 'Claude accounts are not available on this server' }, 503);
    return null;
  };

  /**
   * For every route that changes which account is signed in or live here —
   * adding one, removing one, making one live, the RunHQ pool on or off, and
   * the auto-switch settings that swap the live account on their own: the
   * owner's alone where the sign-in is the owner's (coderLogin.ownerSignInGate).
   * Reading the snapshot and re-measuring usage change nothing and stay with `refused`.
   */
  const signInGate = ownerSignInGate(deps);
  const refusedChange = (c: Ctx): Response | null => refused(c) ?? signInGate(c);

  const failed = (c: Ctx, err: unknown): Response => {
    if (err instanceof ClaudeAccountPoolError) return c.json({ success: false, error: err.message }, err.status);
    if (err instanceof RunhqInferenceError) return c.json({ success: false, error: err.message }, err.status);
    if (err instanceof CliLockTimeoutError) return c.json({ success: false, error: err.message }, 503);
    console.error('[ClaudeAccounts] request failed:', err);
    return c.json({ success: false, error: err instanceof Error ? err.message : String(err) }, 500);
  };

  api.get('/coders/claude/accounts', (c) => {
    const no = refused(c);
    if (no) return no;
    return c.json({ success: true, data: pool!.snapshot() });
  });

  api.post('/coders/claude/accounts/refresh', async (c) => {
    const no = refused(c);
    if (no) return no;
    try {
      return c.json({ success: true, data: await pool!.refreshNow() });
    } catch (err) {
      return failed(c, err);
    }
  });

  api.put('/coders/claude/accounts/settings', async (c) => {
    const no = refusedChange(c);
    if (no) return no;
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return c.json({ success: false, error: 'Invalid request body' }, 400);
    const input: { autoSwitch?: boolean; thresholdPercent?: number } = {};
    if ('autoSwitch' in body) {
      if (typeof body.autoSwitch !== 'boolean') return c.json({ success: false, error: 'autoSwitch must be true or false' }, 400);
      input.autoSwitch = body.autoSwitch;
    }
    if ('thresholdPercent' in body) {
      if (typeof body.thresholdPercent !== 'number' || !Number.isFinite(body.thresholdPercent)) {
        return c.json({ success: false, error: 'thresholdPercent must be a number' }, 400);
      }
      input.thresholdPercent = body.thresholdPercent;
    }
    return c.json({ success: true, data: pool!.updateSettings(input) });
  });

  api.post('/coders/claude/accounts/add/start', async (c) => {
    const no = refusedChange(c);
    if (no) return no;
    try {
      const add = await pool!.startAdd();
      return c.json({ success: add.phase !== 'failed', data: pool!.snapshot() });
    } catch (err) {
      return failed(c, err);
    }
  });

  api.post('/coders/claude/accounts/add/code', async (c) => {
    const no = refusedChange(c);
    if (no) return no;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const code = typeof body.code === 'string' ? body.code : '';
    if (!code.trim() || code.length > 2048) return c.json({ success: false, error: 'Paste the code from the sign-in page' }, 400);
    pool!.submitAddCode(code);
    return c.json({ success: true, data: pool!.snapshot() });
  });

  api.post('/coders/claude/accounts/add/cancel', (c) => {
    const no = refusedChange(c);
    if (no) return no;
    pool!.cancelAdd();
    return c.json({ success: true, data: pool!.snapshot() });
  });

  const runhqRoute = (act: (service: NonNullable<typeof runhq>) => Promise<void> | void) => async (c: Ctx): Promise<Response> => {
    const no = refusedChange(c);
    if (no) return no;
    if (!runhq) return c.json({ success: false, error: 'RunHQ pool is not available on this server' }, 503);
    try {
      await act(runhq);
      return c.json({ success: true, data: pool!.snapshot() });
    } catch (err) {
      return failed(c, err);
    }
  };
  // Before the `:id` routes, which would otherwise take "runhq" for an account.
  api.post('/coders/claude/accounts/runhq', runhqRoute((service) => service.add()));
  api.post('/coders/claude/accounts/runhq/activate', runhqRoute((service) => service.use()));
  api.delete('/coders/claude/accounts/runhq', runhqRoute((service) => service.remove()));

  api.post('/coders/claude/accounts/:id/activate', async (c) => {
    const no = refusedChange(c);
    if (no) return no;
    const id = c.req.param('id');
    if (!isClaudeAccountId(id)) return c.json({ success: false, error: 'No such account' }, 404);
    try {
      return c.json({ success: true, data: await pool!.activate(id) });
    } catch (err) {
      return failed(c, err);
    }
  });

  api.delete('/coders/claude/accounts/:id', async (c) => {
    const no = refusedChange(c);
    if (no) return no;
    const id = c.req.param('id');
    if (!isClaudeAccountId(id)) return c.json({ success: false, error: 'No such account' }, 404);
    try {
      return c.json({ success: true, data: await pool!.remove(id) });
    } catch (err) {
      return failed(c, err);
    }
  });

  return api;
}
