/**
 * The loopback guard: no other uid may talk to a private browser job's ports.
 *
 * Loopback is one network for every uid on the machine. With Isolate jobs on, a private job's dev server is the job's
 * uid's, and the preview proxy refuses it to anyone else (PreviewPortPrivacy) — but any other job could connect to
 * 127.0.0.1:<port> itself and relay it. Checked here, in the kernel, with an nftables table the isolation policy owns:
 *
 *   - every new connection to a local address records who opened it, in the connection's conntrack mark: the uid when
 *     it is root (0) or a private job's own, a "stranger" mark for everyone else (`originator` map);
 *   - every packet a private job's socket sends (`meta skuid`: for a SYN-ACK the listening socket's owner) is dropped
 *     unless the connection was opened by that job itself or by root (the server: its preview proxy, its probes)
 *     (`allowed` pairs). A stranger's SYN never gets its SYN-ACK: the handshake never completes, so no byte flows
 *     either way.
 *
 * A private job's uid is protected before anything of it launches (IsolationPolicy.launch) and stays so for good (the
 * job never stops being private). TCP and UDP replies over IPv4 and IPv6 are covered.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';

export const LOOPBACK_TABLE = 'runhq_loopback';
/** The conntrack mark of a connection opened by neither root nor a private job's own uid. */
export const STRANGER_MARK = 0xfffffffe;

export interface NftResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `nft` (a test seam). */
export type NftRunner = (args: string[], input?: string) => NftResult;

/** Where `nft` lives on this image (nftables), or null. */
export function findNft(candidates = ['/usr/sbin/nft', '/sbin/nft', '/usr/bin/nft']): string | null {
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // Not here.
    }
  }
  return null;
}

function liveRunner(nft: string): NftRunner {
  return (args, input) => {
    const r = spawnSync(nft, args, { input, encoding: 'utf8', timeout: 10_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ? String(r.error) : '') };
  };
}

/** The whole table for these private uids, as one nft script (replaced atomically: one transaction). */
export function loopbackRuleset(privateUids: readonly number[], table = LOOPBACK_TABLE): string {
  const uids = [...new Set(privateUids)].filter((u) => Number.isInteger(u) && u > 0).sort((a, b) => a - b);
  const originator = ['0 : 0', ...uids.map((u) => `${u} : ${u}`)].join(', ');
  const priv = uids.length ? ` elements = { ${uids.join(', ')} }` : '';
  const allowed = uids.length ? ` elements = { ${uids.flatMap((u) => [`${u} . ${u}`, `${u} . 0`]).join(', ')} }` : '';
  return [
    // Create-then-delete makes the delete valid whether or not the table exists: the replacement is one transaction.
    `table inet ${table} {}`,
    `delete table inet ${table}`,
    `table inet ${table} {`,
    `  map originator { typeof meta skuid : ct mark; elements = { ${originator} } }`,
    `  set private_uids { typeof meta skuid;${priv} }`,
    `  set allowed { typeof meta skuid . ct mark;${allowed} }`,
    '  chain output {',
    '    type filter hook output priority filter; policy accept;',
    `    fib daddr type local ct state new ct mark set ${STRANGER_MARK}`,
    '    fib daddr type local ct state new ct mark set meta skuid map @originator',
    '    meta skuid @private_uids meta skuid . ct mark != @allowed counter drop',
    '  }',
    '}',
    '',
  ].join('\n');
}

export class LoopbackGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LoopbackGuardError';
  }
}

export class LoopbackGuard {
  private readonly run: NftRunner | null;
  private readonly table: string;
  /** The uids this guard has protected since it was installed. */
  private readonly protectedUids = new Set<number>();
  private installed = false;

  constructor(deps: { nft?: NftRunner | null; table?: string } = {}) {
    if (deps.nft !== undefined) this.run = deps.nft;
    else {
      const nft = findNft();
      this.run = nft ? liveRunner(nft) : null;
    }
    this.table = deps.table ?? LOOPBACK_TABLE;
  }

  /** Why the guard cannot work on this machine, or null. */
  blocker(): string | null {
    return this.run ? null : 'nftables (nft) is not installed';
  }

  /** (Re)write the whole table for exactly these private uids. Throws when the kernel refuses it. */
  install(privateUids: readonly number[]): void {
    const nft = this.require();
    const r = nft(['-f', '-'], loopbackRuleset(privateUids, this.table));
    if (r.status !== 0) throw new LoopbackGuardError(`nft refused the loopback guard: ${r.stderr.trim() || `status ${r.status}`}`);
    this.protectedUids.clear();
    for (const u of privateUids) this.protectedUids.add(u);
    this.installed = true;
  }

  /** No other uid may talk to `uid`'s sockets from now on (idempotent). Throws when it could not be made so. */
  protect(uid: number): void {
    if (!Number.isInteger(uid) || uid <= 0) throw new LoopbackGuardError(`not a principal uid: ${uid}`);
    if (this.installed && this.protectedUids.has(uid)) return;
    if (!this.installed) {
      this.install([...this.protectedUids, uid]);
      return;
    }
    const nft = this.require();
    const t = `inet ${this.table}`;
    const script = [
      `add element ${t} originator { ${uid} : ${uid} }`,
      `add element ${t} allowed { ${uid} . ${uid}, ${uid} . 0 }`,
      `add element ${t} private_uids { ${uid} }`,
      '',
    ].join('\n');
    const r = nft(['-f', '-'], script);
    if (r.status !== 0) throw new LoopbackGuardError(`nft could not protect uid ${uid}: ${r.stderr.trim() || `status ${r.status}`}`);
    this.protectedUids.add(uid);
  }

  /** Remove the table (the switch is off: nothing is isolated, so nothing is guarded either). */
  remove(): void {
    if (!this.run) return;
    this.run(['-f', '-'], `table inet ${this.table} {}\ndelete table inet ${this.table}\n`);
    this.installed = false;
    this.protectedUids.clear();
  }

  /**
   * Read the table back from the kernel: null when it holds the rule and protects every uid this guard protected;
   * otherwise why not (a root that flushed the ruleset, an `nft` that failed). The functional proof is the self-check.
   */
  verify(): string | null {
    if (!this.run) return this.blocker();
    const r = this.run(['-j', 'list', 'table', 'inet', this.table]);
    if (r.status !== 0) return `the loopback guard is not installed (${r.stderr.trim() || `status ${r.status}`})`;
    let parsed: { nftables?: Array<Record<string, unknown>> };
    try {
      parsed = JSON.parse(r.stdout) as typeof parsed;
    } catch {
      return 'the loopback guard could not be read back';
    }
    const items = parsed.nftables ?? [];
    const rules = items.filter((i) => 'rule' in i).length;
    if (rules < 3) return 'the loopback guard has lost its rules';
    const set = items.find((i) => 'set' in i && (i.set as { name?: string }).name === 'private_uids')?.set as { elem?: unknown[] } | undefined;
    const present = new Set((set?.elem ?? []).map((e) => Number(e)));
    for (const u of this.protectedUids) if (!present.has(u)) return `the loopback guard no longer protects uid ${u}`;
    return null;
  }

  private require(): NftRunner {
    if (!this.run) throw new LoopbackGuardError(this.blocker()!);
    return this.run;
  }
}
