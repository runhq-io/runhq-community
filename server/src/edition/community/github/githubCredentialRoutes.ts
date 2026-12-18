/**
 * Settings › GitHub (Community): which credential this server uses for
 * GitHub, and saving / clearing the owner's personal access token.
 *
 *   GET    /settings/github         → GitHubCredentialStatus
 *   PUT    /settings/github/token   { token, apiBaseUrl? } → verified against GitHub, saved
 *   DELETE /settings/github/token   → forgotten (the gh CLI login, if any, takes over)
 *
 * Owner / administrator only, reading included: the status names the GitHub
 * account the server acts as. The token itself is never sent back.
 */
import type { Hono } from 'hono';
import { z } from 'zod';
import type { Config } from '../../../config.js';
import type { RoleService } from '../../../services/RoleService.js';
import type { Variables } from '../../../http/routes/deps.js';
import { createPermissionHelpers } from '../../../http/routes/deps.js';
import { GitHubApiError } from './GitHubRestClient.js';
import type { LocalGitHubCredentials } from './LocalGitHubCredentials.js';

export interface GitHubCredentialRouteDeps {
  config: Config;
  roleService: RoleService;
  credentials: Pick<LocalGitHubCredentials, 'status' | 'saveToken' | 'clearToken'>;
}

const saveSchema = z.object({
  token: z.string().min(1).max(512),
  apiBaseUrl: z.string().url().max(512).nullish(),
});

/** HTTP status for a failed save: GitHub's verdict on the token, or our 400. */
function saveFailureStatus(err: GitHubApiError): 400 | 422 | 429 | 502 {
  if (err.code === 'rate_limited') return 429;
  if (err.code === 'bad_credentials' || err.code === 'forbidden') return 422;
  if (err.status === 400) return 400;
  return 502;
}

export function registerGitHubCredentialRoutes(app: Hono<{ Variables: Variables }>, deps: GitHubCredentialRouteDeps): void {
  const { requireServerPermission } = createPermissionHelpers(deps.config, deps.roleService);

  app.get('/settings/github', async (c) => {
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    return c.json({ success: true, data: await deps.credentials.status() });
  });

  app.put('/settings/github/token', async (c) => {
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const parsed = saveSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ success: false, error: 'A token is required' }, 400);
    try {
      const data = await deps.credentials.saveToken({
        token: parsed.data.token,
        apiBaseUrl: parsed.data.apiBaseUrl ?? null,
        savedByUserId: c.get('userId') ?? null,
      });
      return c.json({ success: true, data });
    } catch (err) {
      if (err instanceof GitHubApiError) {
        return c.json({ success: false, error: err.message, ...(err.code ? { code: err.code } : {}) }, saveFailureStatus(err));
      }
      throw err;
    }
  });

  app.delete('/settings/github/token', async (c) => {
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    return c.json({ success: true, data: await deps.credentials.clearToken() });
  });
}
