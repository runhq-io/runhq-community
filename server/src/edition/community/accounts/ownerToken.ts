/**
 * The one-time owner token: until the owner
 * account exists, whoever holds this token may create it.
 *
 * Made fresh at every boot while there is no owner (256 random bits), written
 * to `<dataDir>/owner-token` (0600, in a data dir nobody else may write) for
 * whoever missed the console line, and printed as a Jupyter-style sign-in
 * link. Spent when the owner is created: the file is deleted and the token
 * accepted no more.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const OWNER_TOKEN_FILE = 'owner-token';

/**
 * Why `dir` may not hold a secret, or null when it may: it must be a directory
 * this process's user owns that no group or other user can write (they could
 * replace the token, or read one written there before the mode was set).
 */
export function insecureSecretDirReason(dir: string): string | null {
  if (process.platform === 'win32') return null; // POSIX modes do not apply; the profile directory's ACL does.
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dir);
  } catch {
    return `${dir} does not exist`;
  }
  if (!stat.isDirectory()) return `${dir} is not a directory`;
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return `${dir} belongs to another user`;
  if ((stat.mode & 0o022) !== 0) return `${dir} can be written by other users (mode ${(stat.mode & 0o777).toString(8)}); run: chmod go-w ${dir}`;
  return null;
}

/** Write `contents` to `file`, readable by this user alone, replacing what was there (never through a symlink). */
export function writeSecretFile(file: string, contents: string): void {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    fs.writeSync(fd, contents);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

export class OwnerToken {
  private hash: Buffer | null = null;
  /** Where the token is written down. */
  readonly file: string;

  constructor(private readonly dataDir: string) {
    this.file = path.join(dataDir, OWNER_TOKEN_FILE);
  }

  /**
   * Make this boot's token and write it down; returns it. Throws when the data
   * dir is not safe to hold it.
   */
  issue(): string {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const unsafe = insecureSecretDirReason(this.dataDir);
    if (unsafe) throw new Error(`RunHQ won't write the owner sign-in token: ${unsafe}.`);
    const token = randomBytes(32).toString('base64url');
    writeSecretFile(this.file, `${token}\n`);
    this.hash = digest(token);
    return token;
  }

  /** Whether `token` is this boot's unspent owner token (constant time). */
  matches(token: unknown): boolean {
    if (!this.hash || typeof token !== 'string' || token.length === 0 || token.length > 256) return false;
    return timingSafeEqual(digest(token), this.hash);
  }

  /** The owner exists: the token is spent and its file removed. */
  spend(): void {
    this.hash = null;
    fs.rmSync(this.file, { force: true });
  }
}
