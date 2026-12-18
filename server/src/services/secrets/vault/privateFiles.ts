// server/src/services/secrets/vault/privateFiles.ts
/**
 * Owner-only file primitives for the vault directory.
 *
 *   · directories are 0700 (tightened if they already exist looser) and must be
 *     real directories owned by this uid — never a symlink someone planted;
 *   · files are created 0600 and opened with O_NOFOLLOW, so a symlink at a
 *     vault path is refused by the kernel rather than followed;
 *   · writes are atomic: temp file (0600, O_EXCL) → write → fsync → rename →
 *     fsync the directory, so a crash leaves either the old or the new
 *     contents, never a torn file.
 */
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { SecretVaultError } from './errors.js';

const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

/** Create `dir` (and parents) 0700, or verify + tighten an existing one. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new SecretVaultError(`${dir} must be a real directory, not a symlink or file. Move it aside and restart.`);
  }
  const uid = currentUid();
  if (uid !== null && st.uid !== uid) {
    throw new SecretVaultError(`${dir} is owned by uid ${st.uid}, not by this server (uid ${uid}). Fix its ownership and restart.`);
  }
  // eslint-disable-next-line no-bitwise
  if ((st.mode & 0o777) !== PRIVATE_DIR_MODE) chmodSync(dir, PRIVATE_DIR_MODE);
}

/**
 * Read a private file. Returns null when it does not exist. Refuses symlinks
 * (O_NOFOLLOW) and anything that is not a regular file; tightens a file that is
 * readable by group/other back to 0600.
 */
export function readPrivateFile(path: string): Buffer | null {
  let fd: number;
  try {
    // eslint-disable-next-line no-bitwise
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw new SecretVaultError(`${path} is a symlink; secret files are never read through symlinks. Replace it with the real file.`);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new SecretVaultError(`${path} is not a regular file.`);
    // eslint-disable-next-line no-bitwise
    if ((st.mode & 0o077) !== 0) fchmodSync(fd, PRIVATE_FILE_MODE);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** True ⟺ `path` exists (as anything, including a dangling symlink). */
export function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** Write `data` to a fresh 0600 temp file next to `finalPath`, fsynced. Returns the temp path. */
function writeTempFile(finalPath: string, data: string | Buffer): string {
  const tmp = join(dirname(finalPath), `.${basename(finalPath)}.${randomBytes(8).toString('hex')}.tmp`);
  // eslint-disable-next-line no-bitwise
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, PRIVATE_FILE_MODE);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    unlinkSync(tmp);
    throw err;
  }
  closeSync(fd);
  return tmp;
}

/**
 * Persist the rename itself. Directory fsync is how POSIX makes a rename
 * durable; platforms that cannot open a directory for fsync (Windows) report
 * EISDIR/EPERM/EINVAL and offer no equivalent, so there is nothing further to do.
 */
function fsyncDir(dir: string): void {
  let fd: number;
  try {
    fd = openSync(dir, constants.O_RDONLY);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EISDIR' || code === 'EPERM' || code === 'EACCES') return;
    throw err;
  }
  try {
    fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'EPERM' && code !== 'EBADF') throw err;
  } finally {
    closeSync(fd);
  }
}

/** Atomically replace `path` with `data` (0600). */
export function writePrivateFileAtomic(path: string, data: string | Buffer): void {
  const tmp = writeTempFile(path, data);
  try {
    renameSync(tmp, path);
  } catch (err) {
    unlinkSync(tmp);
    throw err;
  }
  fsyncDir(dirname(path));
}

/**
 * Atomically create `path` with `data` (0600) ONLY if it does not exist yet.
 * `link(2)` fails with EEXIST instead of overwriting, so two racing creators
 * cannot both win. Returns false when the file already existed.
 */
export function createPrivateFileExclusive(path: string, data: string | Buffer): boolean {
  const tmp = writeTempFile(path, data);
  try {
    linkSync(tmp, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally {
    unlinkSync(tmp);
  }
  fsyncDir(dirname(path));
  return true;
}

/** Remove a file; true when it existed. */
export function removeFile(path: string): boolean {
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  fsyncDir(dirname(path));
  return true;
}
