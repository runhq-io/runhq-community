/**
 * Community's member directory: the local accounts that have signed up
 * (invitations not yet accepted are nobody's yet). Read straight from the
 * server's database, so it is always loaded and never stale; every change to
 * the accounts is announced as a refresh, which is how the server lets go of
 * what a removed member left behind (DepartedMemberSessions).
 */
import type { CommitAuthorMember, GitIdentity, MemberDirectory } from '../../memberDirectory.js';
import { normalizeEmail } from './accountStore.js';
import type { LocalAccounts } from './LocalAccounts.js';

export class LocalMemberDirectory implements MemberDirectory {
  private readonly listeners = new Set<(members: ReadonlySet<string>) => void>();

  constructor(private readonly accounts: LocalAccounts) {
    accounts.on('accounts-changed', () => this.announce());
  }

  private account(userId: string | null | undefined) {
    if (!userId) return null;
    const account = this.accounts.store.get(userId);
    return account && !account.pending ? account : null;
  }

  lookup(userId: string | null | undefined): GitIdentity | null {
    const account = this.account(userId);
    return account ? { name: account.name, email: account.email } : null;
  }

  memberForEmail(email: string | null | undefined): CommitAuthorMember | null {
    if (!email) return null;
    const account = this.accounts.store.byEmail(normalizeEmail(email));
    return account && !account.pending ? { userId: account.id, displayName: account.name } : null;
  }

  isOwner(userId: string | null | undefined): boolean {
    return this.account(userId)?.isOwner ?? false;
  }

  members(): ReadonlySet<string> {
    return new Set(this.accounts.store.list().filter((a) => !a.pending).map((a) => a.id));
  }

  onRefreshed(fn: (members: ReadonlySet<string>) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  ensureFresh(): void {
    // Always fresh: it reads the database.
  }

  async refresh(): Promise<void> {
    this.announce();
  }

  private announce(): void {
    if (this.listeners.size === 0) return;
    const members = this.members();
    for (const fn of [...this.listeners]) {
      try {
        fn(members);
      } catch (err) {
        console.warn('[LocalMemberDirectory] listener failed:', err);
      }
    }
  }
}
