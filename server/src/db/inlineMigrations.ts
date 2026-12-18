/**
 * Named, run-once schema steps for tables an edition owns (Community's
 * tickets, its local accounts), kept apart from the shared schema's
 * `PRAGMA user_version` counter so each evolves without contending with it.
 *
 * Each step is applied once and recorded in `applied_inline_migrations` (the
 * server's run-once ledger, see db/index.ts `migrateWorktreeRulesDefaultOff`)
 * in the same transaction as its DDL, so a step is either fully applied and
 * recorded or not at all. Steps are append-only: a shipped step is never
 * edited, a change is a new step.
 */
import type { Database } from 'better-sqlite3';

export interface InlineMigration {
  /** Ledger key: `<owner>/<NNNN>-<what>`. Never renamed once shipped. */
  key: string;
  up(sqlite: Database): void;
}

function ensureLedger(sqlite: Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS applied_inline_migrations (
      key TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);
}

/** The ledger keys already applied whose key starts with `prefix`, in key order. */
export function appliedInlineMigrations(sqlite: Database, prefix: string): string[] {
  ensureLedger(sqlite);
  const rows = sqlite
    .prepare("SELECT key FROM applied_inline_migrations WHERE substr(key, 1, length(?)) = ? ORDER BY key")
    .all(prefix, prefix) as Array<{ key: string }>;
  return rows.map((r) => r.key);
}

/**
 * Apply every step this database has not had yet, in order. Idempotent and
 * cheap once current (one ledger read per step). Returns the keys it applied.
 */
export function applyInlineMigrations(sqlite: Database, migrations: readonly InlineMigration[]): string[] {
  ensureLedger(sqlite);
  const isApplied = sqlite.prepare('SELECT 1 FROM applied_inline_migrations WHERE key = ?');
  const record = sqlite.prepare('INSERT INTO applied_inline_migrations (key, applied_at) VALUES (?, ?)');
  const applied: string[] = [];
  for (const step of migrations) {
    if (isApplied.get(step.key)) continue;
    // DDL and its ledger row commit together: a crash mid-step leaves neither.
    sqlite.transaction(() => {
      step.up(sqlite);
      record.run(step.key, Date.now());
    })();
    applied.push(step.key);
  }
  return applied;
}
