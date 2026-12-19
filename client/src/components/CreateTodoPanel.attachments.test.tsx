// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { render, fireEvent, waitFor, act } from '@testing-library/react';
import { CreateTodoPanel } from './CreateTodoPanel';

describe('CreateTodoPanel attachments', () => {
  let uploadFile: Mock<(file: File, name: string) => Promise<{ filename: string; mimeType: string } | null>>;
  let previousServer: unknown;

  beforeEach(() => {
    uploadFile = vi.fn(async (_file: File, name: string): Promise<{ filename: string; mimeType: string } | null> => ({ filename: `stored-${name}`, mimeType: 'image/png' }));
    // jsdom has no object URLs; pending image tiles preview the local file through one.
    URL.createObjectURL = vi.fn(() => 'blob:preview');
    URL.revokeObjectURL = vi.fn();
    previousServer = (window as any).server;
    (window as any).server = {
      ...(previousServer as object),
      todos: { uploadFile, fetchImageBlob: vi.fn().mockResolvedValue(null) },
    };
  });

  afterEach(() => {
    (window as any).server = previousServer;
  });

  it('lets the picker select several files and uploads each in order', async () => {
    const { container } = render(<CreateTodoPanel onClose={vi.fn() as any} onCreate={async () => true} />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.multiple).toBe(true);

    const files = ['a.png', 'b.png', 'c.png'].map((n) => new File(['x'], n, { type: 'image/png' }));
    fireEvent.change(input, { target: { files } });

    await waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(3));
    expect(uploadFile.mock.calls.map(([, name]) => name)).toEqual(['a.png', 'b.png', 'c.png']);
  });

  it('holds Create Todo until every file has landed, then names the failures', async () => {
    let release: () => void = () => {};
    uploadFile
      .mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(null); }))
      .mockResolvedValueOnce({ filename: 'stored-b.png', mimeType: 'image/png' });
    const { container, getByPlaceholderText } = render(
      <CreateTodoPanel onClose={vi.fn() as any} onCreate={async () => true} />,
    );
    fireEvent.change(getByPlaceholderText('Title (optional)'), { target: { value: 'With screenshots' } });
    const createButton = () =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('Create task'))!;
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: ['a.png', 'b.png'].map((n) => new File(['x'], n, { type: 'image/png' })) } });

    await waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(1));
    expect(createButton().disabled).toBe(true);

    await act(async () => release());
    await waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(createButton().disabled).toBe(false));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('a.png');
  });

  it('uploads files dropped anywhere on the panel, and ignores dragged text', async () => {
    const { container } = render(<CreateTodoPanel onClose={vi.fn() as any} onCreate={async () => true} />);
    const panel = container.firstElementChild as HTMLElement;
    const files = ['a.zip', 'b.png'].map((n) => new File(['x'], n));
    const fileDrag = { dataTransfer: { types: ['Files'], files, items: [], dropEffect: 'none' } };

    fireEvent.dragEnter(panel, fileDrag);
    expect(container.textContent).toContain('dropFilesToAttach');
    fireEvent.drop(panel, fileDrag);
    expect(container.textContent).not.toContain('dropFilesToAttach');

    await waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(2));
    expect(uploadFile.mock.calls.map(([, name]) => name)).toEqual(['a.zip', 'b.png']);

    const textDrag = { dataTransfer: { types: ['text/plain'], files: [], items: [] } };
    fireEvent.dragEnter(panel, textDrag);
    fireEvent.drop(panel, textDrag);
    expect(uploadFile).toHaveBeenCalledTimes(2);
  });
});
