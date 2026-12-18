/**
 * The access policy of a server no cloud feeds (Community): no address is
 * restricted — who may reach the server at all is settled by where it listens
 * and its request guard — but sign-outs this server decides are enforced like
 * everywhere else: sessions a local account ended, and members who left
 * (`DepartedMemberSessions`), whose cutoffs survive a restart.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { IpNotAllowedBody } from '@runhq/server-protocol';
import { writeFileAtomic } from '../utils/writeFileAtomic.js';
import { MemberSignOuts, type AccessPolicy, type NetworkCredential, type SessionSource } from './accessPolicy.js';

const persistedSchema = z.object({
  v: z.literal(1),
  departed: z.array(z.object({ userId: z.string().min(1), notBeforeMs: z.number() })).max(10000),
});

export interface LocalAccessPolicyOptions {
  /** Where departed members' cutoffs are kept; null keeps them in memory only. */
  filePath: string | null;
  now?: () => number;
}

export class LocalAccessPolicy implements AccessPolicy {
  private readonly events = new EventEmitter<{ change: [] }>();
  private readonly signOuts = new MemberSignOuts(() => this.events.emit('change'));
  private readonly now: () => number;

  constructor(private readonly options: LocalAccessPolicyOptions) {
    this.now = options.now ?? Date.now;
  }

  signedOut(credential: NetworkCredential): boolean {
    return this.signOuts.signedOut(credential);
  }

  addressRefusal(): IpNotAllowedBody | null {
    return null;
  }

  revokeMembers(userIds: readonly string[], atMs: number = this.now()): void {
    if (!this.signOuts.revoke(userIds, atMs)) return;
    this.persist();
    this.events.emit('change');
  }

  addSessionSource(source: SessionSource): void {
    this.signOuts.addSessionSource(source);
  }

  whenSynced(): Promise<void> {
    return Promise.resolve();
  }

  onChange(listener: () => void): () => void {
    this.events.on('change', listener);
    return () => this.events.off('change', listener);
  }

  /** Load the kept cutoffs. A missing file is an empty policy; a corrupt one is reported and ignored. */
  load(): void {
    const file = this.options.filePath;
    if (!file) return;
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[AccessPolicy] could not read ${file}:`, (err as Error).message);
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      console.warn(`[AccessPolicy] ${file} is not JSON — ignored`);
      return;
    }
    const parsed = persistedSchema.safeParse(json);
    if (!parsed.success) {
      console.warn(`[AccessPolicy] ${file} is malformed — ignored`);
      return;
    }
    this.signOuts.restoreDeparted(parsed.data.departed);
  }

  private persist(): void {
    const file = this.options.filePath;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeFileAtomic(file, JSON.stringify({ v: 1, departed: this.signOuts.departedCutoffs() }));
    } catch (err) {
      // Still enforced in memory; only a restart within the retention window would forget it.
      console.error(`[AccessPolicy] could not persist ${file}:`, err instanceof Error ? err.message : err);
    }
  }
}
