// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useJobStore, useProjectStore } from '@runhq/ui';
import { useTodoStore } from '../../stores/todoStore';
import type { Channel } from '@runhq/server-protocol';

const PROJECT_ID = 'proj-abc';

const todoChannel: Channel = {
  id: 'chan-todo',
  name: 'todo',
  type: 'todo',
  projectId: PROJECT_ID,
  sortOrder: 0,
} as unknown as Channel;

vi.mock('@runhq/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@runhq/ui')>();
  return {
    ...actual,
    useAgentEntityList: () => [],
    useChannelsByProject: () => [todoChannel],
  };
});

vi.mock('../../hooks/useProjectGithubLinked', () => ({
  useProjectGithubLinked: () => ({ linked: true, loading: false }),
}));

import { QuickTaskModal } from './QuickTaskModal';

describe('QuickTaskModal — "Attach File" takes a multi-select of any type', () => {
  let container: HTMLDivElement;
  let root: Root;
  let createTodo: ReturnType<typeof vi.fn>;
  let uploadFile: Mock<
    [file: File, originalName?: string, onProgress?: (pct: number) => void],
    Promise<{ filename: string; mimeType: string; originalName?: string } | null>
  >;
  let previousServer: unknown;

  beforeEach(() => {
    createTodo = vi.fn().mockResolvedValue('todo-1');
    useJobStore.setState({ createJob: vi.fn().mockResolvedValue('job-1') as any });
    useTodoStore.setState({ createTodo: createTodo as any });
    useProjectStore.setState({ projects: new Map() });
    // Echo each file back as a stored attachment named after it.
    uploadFile = vi.fn(async (file: File): Promise<{ filename: string; mimeType: string; originalName?: string } | null> => ({
      filename: `stored-${file.name}`,
      mimeType: file.type,
      originalName: file.name,
    }));
    // jsdom has no object URLs; the pending tile previews the local file through one.
    URL.createObjectURL = vi.fn((f: Blob) => `blob:${(f as File).name}`);
    URL.revokeObjectURL = vi.fn();
    previousServer = (window as any).server;
    (window as any).server = {
      ...(previousServer as object),
      todos: { uploadFile, fetchImageBlob: vi.fn().mockResolvedValue(null) },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(<QuickTaskModal projectId={PROJECT_ID} onClose={vi.fn()} onShowJobs={vi.fn()} onSelectJob={vi.fn()} />);
    });
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
    (window as any).server = previousServer;
  });

  function imageInput(): HTMLInputElement {
    return container.querySelector('input[type="file"]') as HTMLInputElement;
  }

  function pngFile(name: string, body: string): File {
    return new File([body], name, { type: 'image/png' });
  }

  async function pick(files: File[]) {
    const input = imageInput();
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // The queue runs on later microtasks; wait until every upload has landed.
    await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(files.length));
    await act(async () => { await Promise.resolve(); });
  }

  it('lets the picker select several files of any type', () => {
    expect(imageInput().multiple).toBe(true);
    expect(imageInput().accept).toBe('');
  });

  it('attaches a non-image file to the todo under its own name', async () => {
    await pick([new File(['<h1>Design</h1>'], 'RunHQ App.html', { type: 'text/html' })]);

    const textarea = container.querySelector('textarea')!;
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setValue.call(textarea, 'Use this design');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { startButton().dispatchEvent(new MouseEvent('click', { bubbles: true })); });

    expect(createTodo).toHaveBeenCalledTimes(1);
    expect(createTodo.mock.calls[0][0].attachments).toEqual([
      { filename: 'stored-RunHQ App.html', mimeType: 'text/html', originalName: 'RunHQ App.html' },
    ]);
  });

  it('uploads every selected image in order and attaches them all to the todo', async () => {
    await pick([pngFile('a.png', 'A'), pngFile('b.png', 'B'), pngFile('c.png', 'C')]);

    expect(uploadFile.mock.calls.map(([f]) => f.name)).toEqual(['a.png', 'b.png', 'c.png']);

    const textarea = container.querySelector('textarea')!;
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setValue.call(textarea, 'Fix these screens');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const start = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('Start job'))!;
    await act(async () => { start.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

    expect(createTodo).toHaveBeenCalledTimes(1);
    expect(createTodo.mock.calls[0][0].attachments.map((a: { filename: string }) => a.filename)).toEqual(
      ['stored-a.png', 'stored-b.png', 'stored-c.png'],
    );
  });

  function startButton(): HTMLButtonElement {
    return Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('Start job'))!;
  }

  it('holds Start Job until every picked image has landed', async () => {
    let release: () => void = () => {};
    uploadFile.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ filename: 'stored-late', mimeType: 'image/png' });
    }));
    const input = imageInput();
    Object.defineProperty(input, 'files', { value: [pngFile('a.png', 'A')], configurable: true });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(1));

    expect(startButton().disabled).toBe(true);
    await act(async () => release());
    await vi.waitFor(() => expect(startButton().disabled).toBe(false));
  });

  it('names the images that could not be uploaded', async () => {
    uploadFile.mockResolvedValueOnce(null);
    await pick([pngFile('broken.png', 'X'), pngFile('fine.png', 'Y')]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('broken.png');
    expect(container.querySelector('[role="alert"]')?.textContent).not.toContain('fine.png');
  });

  it('clears the input so the same images can be picked again', async () => {
    await pick([pngFile('a.png', 'A')]);
    expect(imageInput().value).toBe('');
  });
  it('shows each picked image at once, with its own upload progress', async () => {
    const inFlight: { onProgress: (pct: number) => void; land: () => void }[] = [];
    uploadFile.mockImplementation((file, _name, onProgress) => new Promise((resolve) => {
      inFlight.push({ onProgress: onProgress!, land: () => resolve({ filename: `stored-${file.name}`, mimeType: 'image/png' }) });
    }));
    const input = imageInput();
    Object.defineProperty(input, 'files', { value: [pngFile('a.png', 'A'), pngFile('b.png', 'B')], configurable: true });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    await vi.waitFor(() => expect(inFlight).toHaveLength(1));

    // Both previews are on screen before either upload has landed.
    const previews = () => Array.from(container.querySelectorAll('img')).map((img) => img.getAttribute('src'));
    expect(previews()).toEqual(['blob:a.png', 'blob:b.png']);
    const bars = () => Array.from(container.querySelectorAll('[role="progressbar"]'));
    expect(bars()).toHaveLength(2);

    await act(async () => inFlight[0].onProgress(40));
    expect(bars().map((b) => b.getAttribute('aria-valuenow'))).toEqual(['40', '0']);

    await act(async () => inFlight[0].land());
    await vi.waitFor(() => expect(inFlight).toHaveLength(2));
    // a.png landed (its bar is gone); b.png is uploading now.
    expect(bars()).toHaveLength(1);
    expect(bars()[0].getAttribute('aria-label')).toContain('b.png');
    await act(async () => inFlight[1].land());
    await vi.waitFor(() => expect(bars()).toHaveLength(0));
  });

  it('drops a pending image removed before it lands', async () => {
    let land: () => void = () => {};
    uploadFile.mockImplementationOnce((file) => new Promise((resolve) => {
      land = () => resolve({ filename: `stored-${file.name}`, mimeType: 'image/png' });
    }));
    const input = imageInput();
    Object.defineProperty(input, 'files', { value: [pngFile('a.png', 'A')], configurable: true });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    await vi.waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(1));

    const remove = container.querySelector('button[aria-label="Remove a.png"]') as HTMLButtonElement;
    await act(async () => { remove.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(startButton().disabled).toBe(false);

    await act(async () => land());
    expect(container.querySelector('img')).toBeNull();
  });
});
