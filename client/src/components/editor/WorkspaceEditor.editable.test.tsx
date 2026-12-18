// @vitest-environment jsdom
/**
 * One assertion the stubbed-editor suite cannot make: the REAL editor pane
 * mounts writable here, where every review surface mounts it read-only.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { WorkspaceEditor } from './WorkspaceEditor';

const ROOT = '/app/project';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  if (!Range.prototype.getClientRects) {
    // @ts-expect-error test shim — CodeMirror measures during mount
    Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} });
    // @ts-expect-error test shim
    Range.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 });
  }
});

describe('WorkspaceEditor — the real editor pane', () => {
  it('mounts CodeMirror in WRITABLE mode', async () => {
    render(
      <WorkspaceEditor
        root={ROOT}
        bufferKey="srv-1 proj-editable /p"
        listDir={vi.fn(async () => ({
          success: true,
          files: [{ name: 'a.ts', path: `${ROOT}/a.ts`, isDirectory: false }],
        }))}
        readFile={vi.fn(async () => ({ success: true, content: 'const a = 1;\n' }))}
        writeFile={vi.fn(async () => ({ success: true }))}
        searchFiles={vi.fn(async () => ({ success: true, matches: [] }))}
        findFiles={vi.fn(async () => ({ success: true, paths: [] }))}
      />,
    );
    const tree = screen.getByRole('navigation', { name: 'Project files' });
    await waitFor(() => expect(within(tree).getByText('a.ts')).toBeTruthy());
    fireEvent.click(within(tree).getByText('a.ts'));

    await waitFor(() => expect(document.querySelector('.cm-content')).toBeTruthy());
    // The review surfaces render this as "false"; an editor must not.
    expect(document.querySelector('.cm-content')?.getAttribute('contenteditable')).toBe('true');
    expect(document.body.textContent).toContain('const a = 1;');
  });
});
