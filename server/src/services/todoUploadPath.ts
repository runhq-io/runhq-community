import * as path from 'path';

/**
 * Where a task attachment lives on this workspace: `<dataDir>/todo/uploads/<name>`.
 *
 * Attachment names travel through request bodies (`POST /todos`, comments,
 * activity) and the database, so they are untrusted. Every local path for an
 * attachment is built here, and only from a bare file name — never a path —
 * so no name can point the server (which runs as root) at a file outside the
 * uploads directory.
 */

export class InvalidUploadNameError extends Error {
  constructor(name: unknown) {
    super(`Invalid attachment file name: ${JSON.stringify(String(name)).slice(0, 120)}`);
    this.name = 'InvalidUploadNameError';
  }
}

/** A single path segment naming a file directly inside the uploads directory. */
export function isUploadName(name: unknown): name is string {
  return typeof name === 'string'
    && name.length > 0
    && name.length <= 255
    && name !== '.'
    && name !== '..'
    && !/[/\\\0]/.test(name);
}

export function todoUploadDir(dataDir: string): string {
  return path.join(dataDir, 'todo', 'uploads');
}

/** The upload's absolute path; throws InvalidUploadNameError for anything but a bare file name. */
export function todoUploadPath(dataDir: string, name: unknown): string {
  if (!isUploadName(name)) throw new InvalidUploadNameError(name);
  const dir = todoUploadDir(dataDir);
  const resolved = path.join(dir, name);
  if (path.dirname(resolved) !== dir) throw new InvalidUploadNameError(name);
  return resolved;
}
