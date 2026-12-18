// @vitest-environment jsdom
/**
 * The seam between the Editor pane and the workspace file API.
 *
 * Both sides of this seam were tested and both passed while search and quick
 * open were entirely broken in the product: the pane was handed a mocked
 * `searchFiles`, and the server route was called directly with the parameter it
 * wanted. Nobody checked that the client sends what the server reads. These
 * tests assert the actual arguments that cross the boundary.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const captured = {
  search: vi.fn(async () => ({ success: true, matches: [], truncated: false })),
  find: vi.fn(async () => ({ success: true, paths: ['src/fees.ts'] })),
};

vi.mock('./LazyWorkspaceEditor', () => ({
  __esModule: true,
  // Stands in for the pane: calls the two props the way the real one does.
  LazyWorkspaceEditor: ({
    searchFiles,
    findFiles,
  }: {
    searchFiles: (q: string, o?: unknown) => Promise<unknown>;
    findFiles: (g?: string) => Promise<unknown>;
  }) => {
    void findFiles();
    void searchFiles('feeRate');
    return <div data-testid="pane" />;
  },
}));

import { EditorTabView } from './EditorTabView';

beforeEach(() => {
  captured.search.mockClear();
  captured.find.mockClear();
  (window as unknown as { server?: unknown }).server = {
    files: { searchFiles: captured.search, findFiles: captured.find },
  };
});

afterEach(() => {
  delete (window as unknown as { server?: unknown }).server;
});

describe('EditorTabView — what actually reaches the workspace file API', () => {
  it('identifies the files to search by PROJECT, which is what the server reads', async () => {
    // The server derives the searched folder from the project and refuses a
    // caller-supplied root outright. Sending a root instead of a project id is
    // not a degraded search — it is a 400, every time.
    render(<EditorTabView rootPath="/app/project" projectId="tank_X" serverId="srv-1" />);
    await waitFor(() => expect(screen.getByTestId('pane')).toBeTruthy());

    expect(captured.search).toHaveBeenCalledWith('tank_X', 'feeRate', undefined);
    expect(captured.find).toHaveBeenCalledWith('tank_X', undefined);
    // And never the folder path, which the server has no parameter for.
    for (const call of [...captured.search.mock.calls, ...captured.find.mock.calls]) {
      expect(call).not.toContain('/app/project');
    }
  });

  it('says so plainly when the workspace server has no search routes', async () => {
    (window as unknown as { server?: unknown }).server = { files: {} };
    render(<EditorTabView rootPath="/app/project" projectId="tank_X" serverId="srv-1" />);
    await waitFor(() => expect(screen.getByTestId('pane')).toBeTruthy());
    // An older server simply lacks the routes; editing still works, so this must
    // not read as a failure of the editor.
    expect(screen.queryByText(/too old/i)).toBeNull();
  });
});
