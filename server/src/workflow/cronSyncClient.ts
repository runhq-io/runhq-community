import { signPayload, deriveSharedKey } from './security/hmac.js';
import type { CronOwner } from './cronOwner.js';
import type { Scheduler, ScheduleOneShot, ScheduleRepeating, WorkflowSchedule } from '../edition/contracts.js';

export { extractCronSchedules } from './cronSchedules.js';

/**
 * One schedule row, as it goes over the wire to /be. The shape is the edition
 * contract's `WorkflowSchedule` (see `edition/contracts.ts` for both variants):
 * the cloud and the in-process scheduler take exactly the same rows.
 *
 * All instants are ISO-8601 strings (`Date#toISOString()`): a schedule crosses
 * a process boundary, and an absolute instant is the only representation that
 * cannot be mis-read by the other side's clock settings.
 */
export type CronSyncSchedule = WorkflowSchedule;
export type CronSyncRepeating = ScheduleRepeating;
export type CronSyncOneShot = ScheduleOneShot;

export interface CronSyncClientConfig {
  beUrl: string;
  serverId: string;
  serverToken: string;
  /** Debounce window in ms; per-owner. Defaults to 500ms. */
  debounceMs?: number;
  /** For tests/injection. Defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
}

interface PendingSync {
  owner: CronOwner;
  workflowVersion: number;
  schedules: CronSyncSchedule[];
  timer: ReturnType<typeof setTimeout>;
}

/** The cloud `Scheduler`: schedules are held by RunHQ's API, which wakes this machine to fire them. */
export class CronSyncClient implements Scheduler {
  private pending = new Map<string, PendingSync>();
  private readonly sharedKey: string;
  private readonly debounceMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private cfg: CronSyncClientConfig) {
    this.debounceMs = cfg.debounceMs ?? 500;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.sharedKey = deriveSharedKey(cfg.serverToken);
  }

  /**
   * The debounce key, and — mirrored on /be — the scope of the replace.
   * A sync for one owner replaces exactly that owner's schedules; a chat's
   * automations never touch another chat's rows, because the key (and /be's
   * DELETE) name the channel.
   */
  private ownerKey(o: CronOwner): string {
    switch (o.kind) {
      case 'agent': return `agent:${o.agentId}`;
      case 'job':   return `job:${o.jobId}`;
      case 'chat':  return `chat:${o.channelId}`;
      case 'project': return `project:${o.projectId}`;
    }
  }

  /**
   * Schedule a sync for the given owner. Multiple syncs to the same owner
   * within the debounce window collapse into one — only the latest payload wins.
   *
   * The payload is the owner's COMPLETE set of schedules: /be replaces the set,
   * so an omitted schedule is a deleted schedule. For a chat owner that means
   * one call carrying every armed automation of that chat, not one call per
   * automation.
   */
  scheduleSync(owner: CronOwner, workflowVersion: number, schedules: CronSyncSchedule[]): void {
    const key = this.ownerKey(owner);
    const existing = this.pending.get(key);
    if (existing) clearTimeout(existing.timer);

    const timer = setTimeout(() => {
      this.pending.delete(key);
      this.send(owner, workflowVersion, schedules).catch(err => {
        console.error(`[cron-sync] sync ${key} failed:`, err);
      });
    }, this.debounceMs);

    this.pending.set(key, { owner, workflowVersion, schedules, timer });
  }

  /**
   * Flush any pending syncs immediately (e.g. on shutdown).
   * Returns a Promise that resolves when all in-flight syncs complete.
   */
  async flush(): Promise<void> {
    const entries = Array.from(this.pending.entries());
    for (const [, p] of entries) clearTimeout(p.timer);
    this.pending.clear();
    await Promise.all(entries.map(([key, p]) =>
      this.send(p.owner, p.workflowVersion, p.schedules).catch(err => {
        console.error(`[cron-sync] flush ${key} failed:`, err);
      })
    ));
  }

  private async send(owner: CronOwner, workflowVersion: number, schedules: CronSyncSchedule[]): Promise<void> {
    const body = JSON.stringify({
      serverId: this.cfg.serverId,
      owner,
      workflowVersion,
      schedules,
    });
    const ts = new Date().toISOString();
    const sig = signPayload(this.sharedKey, ts, body);

    const res = await this.fetchImpl(`${this.cfg.beUrl}/api/internal/cron-sync`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-runhq-timestamp': ts,
        'x-runhq-signature': sig,
      },
      body,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`cron-sync failed: ${res.status} ${text}`);
    }
  }
}
