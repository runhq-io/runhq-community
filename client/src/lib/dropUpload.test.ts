import { describe, it, expect } from 'vitest';
import { collectDroppedFiles, type DroppedUpload } from './dropUpload';

// --- Fakes mirroring the subset of the HTML Drag and Drop / FileSystem Entry
// APIs that collectDroppedFiles touches. Chromium represents a dropped folder
// as BOTH a (unreadable) File in dataTransfer.files AND a directory entry via
// item.webkitGetAsEntry() — the entry is the only way to read its contents.

interface FakeEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (resolve: (f: File) => void, reject: (e: unknown) => void) => void;
  createReader?: () => { readEntries: (resolve: (e: FakeEntry[]) => void, reject: (e: unknown) => void) => void };
}

const fileEntry = (name: string, contents: string): FakeEntry => ({
  isFile: true,
  isDirectory: false,
  name,
  file: (resolve) => resolve(new File([contents], name)),
});

// readEntries on real browsers returns results in batches (Chromium caps each
// call at 100); an empty batch signals the end. `batches` mimics that.
const dirEntry = (name: string, batches: FakeEntry[][]): FakeEntry => {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => {
      let next = 0;
      return {
        readEntries: (resolve) => {
          resolve(next < batches.length ? batches[next++] : []);
        },
      };
    },
  };
};

interface FakeItem {
  kind: string;
  webkitGetAsEntry?: () => FakeEntry | null;
}

const itemFor = (entry: FakeEntry | null): FakeItem => ({
  kind: 'file',
  webkitGetAsEntry: () => entry,
});

const fakeDataTransfer = (items: FakeItem[], files: File[] = []): DataTransfer =>
  ({ items, files } as unknown as DataTransfer);

const byPath = (uploads: DroppedUpload[]) =>
  [...uploads].map((u) => u.relativePath).sort();

describe('collectDroppedFiles', () => {
  it('collects plain dropped files at the top level', async () => {
    const dt = fakeDataTransfer([
      itemFor(fileEntry('a.txt', 'aaa')),
      itemFor(fileEntry('b.txt', 'bbb')),
    ]);
    const uploads = await collectDroppedFiles(dt);
    expect(byPath(uploads)).toEqual(['a.txt', 'b.txt']);
    expect(await uploads.find((u) => u.relativePath === 'a.txt')!.file.text()).toBe('aaa');
  });

  it('recursively collects a dropped folder, preserving relative paths', async () => {
    const dropped = dirEntry('proj', [[
      fileEntry('readme.md', 'docs'),
      dirEntry('src', [[fileEntry('index.ts', 'code')]]),
    ]]);
    const uploads = await collectDroppedFiles(fakeDataTransfer([itemFor(dropped)]));
    expect(byPath(uploads)).toEqual(['proj/readme.md', 'proj/src/index.ts']);
    expect(await uploads.find((u) => u.relativePath === 'proj/src/index.ts')!.file.text()).toBe('code');
  });

  it('drains every readEntries batch (Chromium returns at most 100 per call)', async () => {
    const dropped = dirEntry('big', [
      [fileEntry('one.txt', '1'), fileEntry('two.txt', '2')],
      [fileEntry('three.txt', '3')],
    ]);
    const uploads = await collectDroppedFiles(fakeDataTransfer([itemFor(dropped)]));
    expect(byPath(uploads)).toEqual(['big/one.txt', 'big/three.txt', 'big/two.txt']);
  });

  it('handles a mixed drop of folders and loose files', async () => {
    const uploads = await collectDroppedFiles(fakeDataTransfer([
      itemFor(fileEntry('loose.txt', 'x')),
      itemFor(dirEntry('dir', [[fileEntry('inner.txt', 'y')]])),
    ]));
    expect(byPath(uploads)).toEqual(['dir/inner.txt', 'loose.txt']);
  });

  it('never reads the directory pseudo-File from dataTransfer.files', async () => {
    // Chromium lists the folder itself in .files; reading it throws
    // NotFoundError. With the entry API available, .files must be ignored.
    const dirPseudoFile = new File([], 'proj');
    const dropped = dirEntry('proj', [[fileEntry('a.txt', 'a')]]);
    const uploads = await collectDroppedFiles(
      fakeDataTransfer([itemFor(dropped)], [dirPseudoFile]),
    );
    expect(byPath(uploads)).toEqual(['proj/a.txt']);
  });

  it('snapshots entries synchronously — the item list dies when the handler yields', async () => {
    const items = [itemFor(fileEntry('a.txt', 'a')), itemFor(fileEntry('b.txt', 'b'))];
    const dt = fakeDataTransfer(items);
    const pending = collectDroppedFiles(dt);
    // Simulate the browser invalidating DataTransferItemList after the drop
    // handler returns: entries fetched after this point would be null.
    for (const item of items) item.webkitGetAsEntry = () => null;
    (dt as unknown as { items: FakeItem[] }).items = [];
    expect(byPath(await pending)).toEqual(['a.txt', 'b.txt']);
  });

  it('falls back to dataTransfer.files when the entry API is unavailable', async () => {
    const files = [new File(['x'], 'plain.txt')];
    const items = [{ kind: 'file' } as FakeItem]; // no webkitGetAsEntry
    const uploads = await collectDroppedFiles(fakeDataTransfer(items, files));
    expect(byPath(uploads)).toEqual(['plain.txt']);
  });

  it('falls back to dataTransfer.files when every entry resolves null', async () => {
    const files = [new File(['x'], 'screenshot.png')];
    const uploads = await collectDroppedFiles(fakeDataTransfer([itemFor(null)], files));
    expect(byPath(uploads)).toEqual(['screenshot.png']);
  });

  it('returns an empty list for an empty drop', async () => {
    expect(await collectDroppedFiles(fakeDataTransfer([]))).toEqual([]);
  });
});
