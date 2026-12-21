// @vitest-environment jsdom
/**
 * A file asked for from elsewhere — a file link in chat — opens in Files:
 * revealed in its folder, opened, and at the line the link named.
 */
import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

vi.mock('../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('react-resizable-panels', () => ({
  PanelGroup: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Panel: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PanelResizeHandle: () => <div />,
}));

const revealLine = vi.hoisted(() => vi.fn());
// CodeMirror needs real DOM measurement; a marker stands in for the editor,
// with the imperative handle the panel drives.
vi.mock('./CodeEditor', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    default: forwardRef(({ value }: { value: string }, ref) => {
      useImperativeHandle(ref, () => ({ openSearch: () => {}, gotoLine: () => {}, revealLine, selectedText: () => '' }), []);
      return <div data-testid="code-editor">{value}</div>;
    }),
  };
});
vi.mock('../api/fileLocations', () => ({
  getRecentFileLocations: vi.fn(async () => []),
  recordFileLocationVisit: vi.fn(async () => []),
  forgetFileLocation: vi.fn(async () => []),
}));

import { WorkerFilesPanel } from './WorkerFilesPanel';

const SRC = '/proj/src';
const FILE = `${SRC}/server.ts`;
const VIDEO = `${SRC}/before-after.mp4`;

const listDir = vi.fn();
const readFile = vi.fn();
const readFileRaw = vi.fn();
const statPath = vi.fn();

beforeEach(() => {
  revealLine.mockReset();
  listDir.mockReset().mockImplementation(async (path: string) => ({
    success: true,
    files: path === SRC
      ? [{ name: 'server.ts', path: FILE, isDirectory: false }, { name: 'before-after.mp4', path: VIDEO, isDirectory: false }]
      : [{ name: 'src', path: SRC, isDirectory: true }],
  }));
  readFile.mockReset().mockImplementation(async (path: string) => ({ success: true, content: `contents of ${path}` }));
  readFileRaw.mockReset().mockResolvedValue({ success: true, blob: new Blob(['x'], { type: 'video/mp4' }) });
  statPath.mockReset().mockResolvedValue({ success: true, isDirectory: false, size: 1 });
  (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => 'blob:media';
  (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => {};
  (window as unknown as { server: unknown }).server = { files: { listDir, readFile, readFileRaw, statPath } };
});

describe('a file asked for from elsewhere', () => {
  it('opens in its folder at the line it names, and is handed back as taken', async () => {
    const request = { path: FILE, line: 42 };
    const handled = vi.fn();
    render(<WorkerFilesPanel rootPath="/proj" openRequest={request} onOpenRequestHandled={handled} />);
    await waitFor(() => expect(screen.getByTestId('code-editor').textContent).toBe(`contents of ${FILE}`));
    expect(listDir).toHaveBeenCalledWith(SRC);
    expect(handled).toHaveBeenCalledWith(request);
    await waitFor(() => expect(revealLine).toHaveBeenCalledWith(42));
  });

  it('plays a recording rather than reading it as text', async () => {
    render(<WorkerFilesPanel rootPath="/proj" openRequest={{ path: VIDEO }} />);
    await waitFor(() => expect(document.querySelector('video')?.getAttribute('src')).toBe('blob:media'));
    expect(readFileRaw).toHaveBeenCalledWith(VIDEO);
    expect(readFile).not.toHaveBeenCalled();
  });
});
