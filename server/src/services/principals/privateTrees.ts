/**
 * The private browser jobs' trees, persisted: which job owns which directory under
 * `<dataDir>/private-trees`, the branch it works on, and the commit it was seeded from. Kept in memory it was lost on
 * every restart, and with it the policy's knowledge that a directory is a job's (so root git ran there — §13.3).
 *
 * One JSON file, root-only (`<dataDir>/isolation/private-trees.json`, 0600 in the 0700 root dir no principal can
 * enter), replaced atomically: written to a fresh O_EXCL file beside it, then renamed over it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

export interface PrivateTreeRecord {
  jobId: string;
  /** The job-owned directory (real path). */
  tree: string;
  branch: string;
  /** The commit the tree was seeded from, pinned by the server at the job's creation (null: it started empty). */
  baseCommit: string | null;
  createdAt: number;
}

const VERSION = 1;

export class PrivateTreeStore {
  private readonly records = new Map<string, PrivateTreeRecord>();

  constructor(
    private readonly file: string,
    private readonly log: (msg: string) => void = (m) => console.warn(m),
  ) {
    this.load();
  }

  private load(): void {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(this.file);
    } catch {
      return; // none yet
    }
    if (!st.isFile() || st.uid !== (process.getuid?.() ?? 0) || (st.mode & 0o077) !== 0) {
      // Not root's own file: nothing in it is believed. Every private job then has no tree, so its launches are
      // refused (fail closed) until it is made again.
      this.log(`[isolation] ${this.file} is not a root-only file; ignoring it`);
      return;
    }
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: number; trees?: PrivateTreeRecord[] };
      if (data.version !== VERSION || !Array.isArray(data.trees)) throw new Error('unknown format');
      for (const r of data.trees) {
        if (typeof r?.jobId === 'string' && typeof r.tree === 'string' && path.isAbsolute(r.tree) && typeof r.branch === 'string') {
          this.records.set(r.jobId, { jobId: r.jobId, tree: r.tree, branch: r.branch, baseCommit: typeof r.baseCommit === 'string' ? r.baseCommit : null, createdAt: Number(r.createdAt) || 0 });
        }
      }
    } catch (err) {
      this.log(`[isolation] could not read ${this.file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private save(): void {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dst = fs.lstatSync(dir);
    if (!dst.isDirectory() || dst.isSymbolicLink() || dst.uid !== (process.getuid?.() ?? 0) || (dst.mode & 0o077) !== 0) {
      throw new Error(`${dir} is not a root-only directory; refusing to keep the private trees there`);
    }
    const staging = `${this.file}.${randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(staging, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeSync(fd, JSON.stringify({ version: VERSION, trees: [...this.records.values()] }, null, 2));
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(staging, this.file);
    } catch (err) {
      fs.rmSync(staging, { force: true });
      throw err;
    }
  }

  get(jobId: string): PrivateTreeRecord | null {
    return this.records.get(jobId) ?? null;
  }

  all(): PrivateTreeRecord[] {
    return [...this.records.values()];
  }

  /** The record of the tree `real` is (or is under), or null. */
  owning(real: string): PrivateTreeRecord | null {
    for (const r of this.records.values()) if (real === r.tree || real.startsWith(r.tree + path.sep)) return r;
    return null;
  }

  put(record: PrivateTreeRecord): void {
    this.records.set(record.jobId, record);
    this.save();
  }

  delete(jobId: string): void {
    if (this.records.delete(jobId)) this.save();
  }
}
