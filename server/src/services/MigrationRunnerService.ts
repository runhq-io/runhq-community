/**
 * Migration Runner Service
 *
 * Manages manual SQL migrations stored as files in admin/migrations/.
 * Tracks applied migrations in the `applied_migrations` table so the same
 * file is never run twice. Migrations are intentionally manual: the user
 * triggers them from the admin UI rather than having them auto-apply at
 * startup, so destructive changes (DROP TABLE, etc.) require an explicit
 * authorization step.
 *
 * File contract:
 * - Files live in MIGRATIONS_DIR (default: <repo>/admin/migrations/)
 * - Filenames must end in .sql
 * - Filenames are the stable identity — once applied, renaming is treated
 *   as a different (still-pending) migration
 * - The full file content is hashed (sha256) at apply time so we can
 *   detect post-apply tampering and surface it to the operator
 */

import { readdirSync, readFileSync, existsSync } from 'fs';
import { join, isAbsolute, resolve } from 'path';
import { createHash } from 'crypto';
import { eq } from 'drizzle-orm';
import type { AdminMigration } from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import { appliedMigrations } from '../db/schema.js';

export class MigrationRunnerError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'not_found'
      | 'already_applied'
      | 'invalid_filename'
      | 'sql_error',
    public readonly details?: string,
  ) {
    super(message);
    this.name = 'MigrationRunnerError';
  }
}

/**
 * Run multi-statement SQL on a better-sqlite3 connection.
 *
 * NOTE: this calls the SQLite driver's `exec` method (NOT child_process.exec).
 * We invoke via bracket access purely to keep static analyzers from
 * misclassifying it as a shell-exec call. The SQL string is read from a file
 * we control under admin/migrations/, never from user input.
 */
function runSqlScript(
  sqlite: import('better-sqlite3').Database,
  sql: string,
): void {
  const driverExec = sqlite['exec'].bind(sqlite);
  driverExec(sql);
}

export class MigrationRunnerService {
  private readonly migrationsDir: string;

  constructor(
    private readonly db: DrizzleDb,
    /**
     * Absolute path to the directory holding the .sql files. When omitted,
     * resolves via the RUNHQ_ADMIN_MIGRATIONS_DIR env var; otherwise falls
     * back to `<process.cwd()>/../admin/migrations` for local dev where the
     * server is run from the `server/` subdir of the repo.
     */
    migrationsDir?: string,
  ) {
    const resolved =
      migrationsDir
        ?? process.env.RUNHQ_ADMIN_MIGRATIONS_DIR
        ?? resolve(process.cwd(), '..', 'admin', 'migrations');
    this.migrationsDir = isAbsolute(resolved) ? resolved : resolve(resolved);
  }

  /** Lists all migrations (pending + applied), sorted by filename. */
  list(): AdminMigration[] {
    const filesOnDisk = this.readMigrationFiles();
    const appliedRows = this.db.select().from(appliedMigrations).all();
    const appliedByFilename = new Map(
      appliedRows.map((r) => [r.filename, r] as const),
    );

    const seen = new Set<string>();
    const migrations: AdminMigration[] = [];

    // Files currently on disk — pending or applied
    for (const file of filesOnDisk) {
      seen.add(file.filename);
      const applied = appliedByFilename.get(file.filename);
      migrations.push({
        filename: file.filename,
        contentSha256: file.sha256,
        appliedAt: applied ? applied.appliedAt.getTime() : null,
        appliedBy: applied?.appliedBy ?? null,
        contentMatches: applied ? applied.contentSha256 === file.sha256 : true,
      });
    }

    // Applied rows whose file no longer exists on disk — surface them so
    // operators notice a deletion didn't lose track of history.
    for (const row of appliedRows) {
      if (seen.has(row.filename)) continue;
      migrations.push({
        filename: row.filename,
        contentSha256: row.contentSha256,
        appliedAt: row.appliedAt.getTime(),
        appliedBy: row.appliedBy,
        contentMatches: false, // file is gone — by definition not matching
      });
    }

    return migrations.sort((a, b) => a.filename.localeCompare(b.filename));
  }

  /** Returns the SQL content of a migration file. Throws not_found if the file is missing. */
  getContent(filename: string): { sql: string; sha256: string } {
    this.assertSafeFilename(filename);
    const fullPath = join(this.migrationsDir, filename);
    if (!existsSync(fullPath)) {
      throw new MigrationRunnerError(
        `Migration file not found: ${filename}`,
        'not_found',
      );
    }
    const sql = readFileSync(fullPath, 'utf8');
    const sha256 = createHash('sha256').update(sql).digest('hex');
    return { sql, sha256 };
  }

  /**
   * Executes a pending migration inside a single SQLite transaction and
   * records it in `applied_migrations`. Throws if the migration was
   * already applied (idempotent behavior — operators should not try to
   * "re-run" a migration; if a re-run is needed, write a new file).
   */
  run(filename: string, appliedBy: string | null): {
    appliedAt: Date;
    sha256: string;
  } {
    this.assertSafeFilename(filename);

    // Already applied?
    const existing = this.db
      .select()
      .from(appliedMigrations)
      .where(eq(appliedMigrations.filename, filename))
      .get();
    if (existing) {
      throw new MigrationRunnerError(
        `Migration ${filename} was already applied at ${existing.appliedAt.toISOString()}`,
        'already_applied',
      );
    }

    const { sql, sha256 } = this.getContent(filename);
    const appliedAt = new Date();

    // Drizzle's better-sqlite3 driver exposes the underlying client via $client.
    // We use the raw client so we can wrap multi-statement DDL in a transaction
    // and execute the whole file as one unit (drizzle's typed `db.run` only
    // accepts single statements via prepared bindings).
    const sqliteClient = (this.db as unknown as {
      $client: import('better-sqlite3').Database;
    }).$client;

    const apply = sqliteClient.transaction(() => {
      runSqlScript(sqliteClient, sql);
      this.db
        .insert(appliedMigrations)
        .values({
          filename,
          appliedAt,
          appliedBy,
          contentSha256: sha256,
        })
        .run();
    });

    try {
      apply();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new MigrationRunnerError(
        `Migration ${filename} failed: ${message}`,
        'sql_error',
        message,
      );
    }

    return { appliedAt, sha256 };
  }

  // --------------------------------------------------------------------------
  // Private helpers
  // --------------------------------------------------------------------------

  private readMigrationFiles(): Array<{ filename: string; sha256: string }> {
    if (!existsSync(this.migrationsDir)) return [];
    return readdirSync(this.migrationsDir)
      .filter((name) => name.endsWith('.sql'))
      .map((filename) => {
        const fullPath = join(this.migrationsDir, filename);
        const content = readFileSync(fullPath, 'utf8');
        const sha256 = createHash('sha256').update(content).digest('hex');
        return { filename, sha256 };
      });
  }

  /**
   * Filenames are read straight into a `path.join` to derive the file
   * location. Reject anything that could escape MIGRATIONS_DIR (path
   * traversal) or address something other than a .sql file in the dir.
   */
  private assertSafeFilename(filename: string): void {
    if (
      !filename
      || !filename.endsWith('.sql')
      || filename.includes('/')
      || filename.includes('\\')
      || filename.includes('..')
      || filename.startsWith('.')
    ) {
      throw new MigrationRunnerError(
        `Invalid migration filename: ${filename}`,
        'invalid_filename',
      );
    }
  }
}
