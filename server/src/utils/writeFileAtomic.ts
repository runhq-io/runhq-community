import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * Replace `dest` with `content` the way the CLI replaces its own files: a
 * sibling written in full, then renamed over. A reader never sees half a
 * file, and a CLI watching the path sees the new one (its mtime moved).
 * The sibling is created exclusively, so nothing planted at its name is
 * written through.
 */
export function writeFileAtomic(dest: string, content: Buffer | string, mode = 0o600): void {
  const staging = path.join(path.dirname(dest), `.${path.basename(dest)}.runhq-${process.pid}-${randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(staging, 'wx', mode);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(staging, dest);
  } catch (err) {
    fs.rmSync(staging, { force: true });
    throw err;
  }
}
