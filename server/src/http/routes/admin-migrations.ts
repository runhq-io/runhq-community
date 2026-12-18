import { Hono } from 'hono';
import type {
  AdminMigrationContentResponse,
  ListAdminMigrationsResponse,
  RunAdminMigrationResponse,
} from '@runhq/server-protocol';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import { MigrationRunnerError } from '../../services/MigrationRunnerService.js';

/**
 * Admin migration routes — list, preview, and run manual SQL migrations
 * stored in admin/migrations/. All endpoints require the `administrator`
 * server permission. The migration runner itself never executes user-supplied
 * SQL — only files staged in the on-disk migrations directory.
 */
export function createAdminMigrationRoutes(
  deps: RouteDeps,
): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { config, roleService, migrationRunner } = deps;
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  // List all migrations (pending + applied)
  api.get('/admin/migrations', (c) => {
    if (!migrationRunner) {
      return c.json({ success: false, error: 'Migration runner not available' }, 503);
    }
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const response: ListAdminMigrationsResponse = {
      migrations: migrationRunner.list(),
    };
    return c.json({ success: true, data: response });
  });

  // Read the SQL contents of a specific migration file (for preview before run)
  api.get('/admin/migrations/:filename', (c) => {
    if (!migrationRunner) {
      return c.json({ success: false, error: 'Migration runner not available' }, 503);
    }
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const filename = c.req.param('filename');
    try {
      const { sql, sha256 } = migrationRunner.getContent(filename);
      const applied = migrationRunner
        .list()
        .find((m) => m.filename === filename);
      const response: AdminMigrationContentResponse = {
        filename,
        sql,
        contentSha256: sha256,
        appliedAt: applied?.appliedAt ?? null,
      };
      return c.json({ success: true, data: response });
    } catch (err) {
      if (err instanceof MigrationRunnerError) {
        const status = err.code === 'not_found' ? 404 : 400;
        return c.json({ success: false, error: err.message, code: err.code }, status);
      }
      throw err;
    }
  });

  // Run a pending migration
  api.post('/admin/migrations/:filename/run', (c) => {
    if (!migrationRunner) {
      return c.json({ success: false, error: 'Migration runner not available' }, 503);
    }
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const filename = c.req.param('filename');
    const userId = c.get('userId');

    try {
      const { appliedAt, sha256 } = migrationRunner.run(filename, userId ?? null);
      const response: RunAdminMigrationResponse = {
        filename,
        appliedAt: appliedAt.getTime(),
        contentSha256: sha256,
      };
      return c.json({ success: true, data: response });
    } catch (err) {
      if (err instanceof MigrationRunnerError) {
        const status =
          err.code === 'not_found' ? 404
          : err.code === 'already_applied' ? 409
          : err.code === 'invalid_filename' ? 400
          : 500;
        return c.json(
          { success: false, error: err.message, code: err.code, details: err.details },
          status,
        );
      }
      throw err;
    }
  });

  return api;
}
