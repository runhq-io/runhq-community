// Collecting uploadable files from a drag-and-drop DataTransfer.
//
// `dataTransfer.files` alone cannot represent a dropped FOLDER: Chromium lists
// the folder itself as a pseudo-File whose contents are unreadable — any read
// (arrayBuffer/text/stream) rejects with "NotFoundError: A requested file or
// directory could not be found at the time an operation was processed." The
// only way to reach the folder's contents is the FileSystem Entry API exposed
// via `DataTransferItem.webkitGetAsEntry()` (supported by all evergreen
// browsers despite the prefix), traversing directory entries recursively.

export interface DroppedUpload {
  file: File;
  /** Path relative to the drop target, e.g. "folder/sub/file.txt". */
  relativePath: string;
}

// Chromium caps each readEntries() call at 100 results; an empty batch signals
// the end, so keep reading until then.
const readAllEntries = (reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> =>
  new Promise((resolve, reject) => {
    const all: FileSystemEntry[] = [];
    const readBatch = () =>
      reader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(all);
          return;
        }
        all.push(...batch);
        readBatch();
      }, reject);
    readBatch();
  });

const entryToFile = (entry: FileSystemFileEntry): Promise<File> =>
  new Promise((resolve, reject) => entry.file(resolve, reject));

const collectEntry = async (
  entry: FileSystemEntry,
  prefix: string,
  out: DroppedUpload[],
): Promise<void> => {
  if (entry.isFile) {
    const file = await entryToFile(entry as FileSystemFileEntry);
    out.push({ file, relativePath: prefix + entry.name });
  } else if (entry.isDirectory) {
    const children = await readAllEntries((entry as FileSystemDirectoryEntry).createReader());
    for (const child of children) {
      await collectEntry(child, `${prefix}${entry.name}/`, out);
    }
  }
};

/**
 * Resolve a drop's DataTransfer into flat files with relative paths, expanding
 * dropped folders recursively.
 *
 * Must be called synchronously from the drop event handler: the browser
 * invalidates DataTransferItemList as soon as the handler yields, so entries
 * are snapshotted before any async work.
 */
export const collectDroppedFiles = (dataTransfer: DataTransfer): Promise<DroppedUpload[]> => {
  const entries: FileSystemEntry[] = [];
  let entryApiAvailable = false;
  for (const item of Array.from(dataTransfer.items ?? [])) {
    if (item.kind !== 'file') continue;
    if (typeof item.webkitGetAsEntry !== 'function') continue;
    entryApiAvailable = true;
    const entry = item.webkitGetAsEntry();
    if (entry) entries.push(entry);
  }

  // No usable entries (entry API missing, or items from a non-filesystem
  // source): fall back to the flat file list. Folders can't be expanded on
  // this path, but plain files still upload.
  if (!entryApiAvailable || entries.length === 0) {
    const files = Array.from(dataTransfer.files ?? []);
    return Promise.resolve(files.map((file) => ({ file, relativePath: file.name })));
  }

  return (async () => {
    const out: DroppedUpload[] = [];
    for (const entry of entries) {
      await collectEntry(entry, '', out);
    }
    return out;
  })();
};
