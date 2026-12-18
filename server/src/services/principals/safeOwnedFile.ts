/**
 * Writing a file for another account without ever acting on a path that account controls.
 *
 * Root must never `chown`/`chmod` a path INSIDE a directory another uid owns, nor open one by name: between the
 * server's stat and its act, the owner can swap the name for a symlink or hardlink to a root-only file, and root then
 * re-owns or overwrites that target — a privilege escalation. So root opens a NEW file it alone creates
 * (`O_CREAT|O_EXCL|O_NOFOLLOW`) and sets the mode and owner on the FILE DESCRIPTOR (`fchmod`/`fchown`), never by path.
 * The directory the file lives in is root's and stays root's (0711 so the account can traverse to read its file).
 */
import * as fs from 'node:fs';

/**
 * Create `file` fresh and write `data` to it, then hand it to `uid:gid` at `mode` — all on the fd. A stale entry at
 * the path is unlinked first (the unlink removes a symlink itself, never following it); the create is `O_EXCL`, so a
 * racing re-plant makes the open fail rather than write through a link. Throws on any failure (the caller must treat
 * a failed hand-over as a failed delivery, never fall back to a path-based chown).
 */
export function writeFileForAccount(file: string, data: Buffer | string, uid: number, gid: number, mode: number): void {
  try {
    fs.rmSync(file, { force: true }); // unlinks a symlink itself; never follows it
  } catch {
    // nothing there
  }
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, mode);
  try {
    fs.writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data);
    fs.fchmodSync(fd, mode); // the open mode is masked by the umask; force it on the fd
    fs.fchownSync(fd, uid, gid); // on the fd — never a path the owner could have swapped for a link
  } finally {
    fs.closeSync(fd);
  }
}
