import { eq, desc, and, sql } from 'drizzle-orm';
import { randomBytes } from 'crypto';
import type { DrizzleDb } from '../db/index.js';
import { serverLogs } from '../db/schema.js';
import type { ServerLogRow } from '../db/schema.js';

type LogLevel = 'info' | 'warn' | 'error';
type LogCategory = 'lifecycle' | 'session' | 'agent' | 'browser' | 'network' | 'database' | 'error';

const MAX_LOGS = 500; // Keep last 500 logs per server

export class LogService {
  constructor(private db: DrizzleDb, private serverId: string) {}

  log(level: LogLevel, category: LogCategory, message: string, details?: Record<string, unknown>): ServerLogRow {
    const id = `log_${randomBytes(8).toString('hex')}`;
    const now = Date.now();

    const row: typeof serverLogs.$inferInsert = {
      id,
      serverId: this.serverId,
      level,
      category,
      message,
      details: details ? JSON.stringify(details) : null,
      createdAt: now,
    };

    this.db.insert(serverLogs).values(row).run();

    // Prune old logs periodically (1 in 10 writes)
    if (Math.random() < 0.1) {
      this.prune();
    }

    return { ...row, details: row.details ?? null } as ServerLogRow;
  }

  info(category: LogCategory, message: string, details?: Record<string, unknown>) {
    return this.log('info', category, message, details);
  }

  warn(category: LogCategory, message: string, details?: Record<string, unknown>) {
    return this.log('warn', category, message, details);
  }

  error(category: LogCategory, message: string, details?: Record<string, unknown>) {
    return this.log('error', category, message, details);
  }

  list(opts?: { limit?: number; before?: number; category?: LogCategory }): ServerLogRow[] {
    const limit = opts?.limit ?? 200;
    const conditions = [eq(serverLogs.serverId, this.serverId)];

    if (opts?.before) {
      conditions.push(sql`${serverLogs.createdAt} < ${opts.before}`);
    }
    if (opts?.category) {
      conditions.push(eq(serverLogs.category, opts.category));
    }

    return this.db
      .select()
      .from(serverLogs)
      .where(and(...conditions))
      .orderBy(desc(serverLogs.createdAt))
      .limit(limit)
      .all();
  }

  private prune() {
    // Delete logs beyond MAX_LOGS for this server
    const cutoff = this.db
      .select({ createdAt: serverLogs.createdAt })
      .from(serverLogs)
      .where(eq(serverLogs.serverId, this.serverId))
      .orderBy(desc(serverLogs.createdAt))
      .limit(1)
      .offset(MAX_LOGS)
      .all();

    if (cutoff.length > 0) {
      this.db
        .delete(serverLogs)
        .where(
          and(
            eq(serverLogs.serverId, this.serverId),
            sql`${serverLogs.createdAt} <= ${cutoff[0].createdAt}`
          )
        )
        .run();
    }
  }
}
