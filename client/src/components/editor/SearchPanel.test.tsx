// @vitest-environment jsdom
/**
 * The search view itself: how a result set reads, and how it is navigated.
 *
 * The wiring (what the toggles send, which run's results win) is covered
 * against the whole pane in WorkspaceEditor.test.tsx; these are the things that
 * are only visible here — highlighting, counting, grouping, collapsing.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SearchPanel, lineSegments, splitPath, totalMatches, type SearchHit } from './SearchPanel';

const hit = (over: Partial<SearchHit> = {}): SearchHit => ({
  file: 'src/services/campaignService.ts',
  line: 12,
  content: 'import { validateTokens } from "./tokens";',
  ranges: [{ start: 9, end: 23 }],
  ...over,
});

describe('lineSegments', () => {
  it('splits a line into matched and unmatched runs', () => {
    expect(lineSegments(hit())).toEqual([
      { text: 'import { ', match: false },
      { text: 'validateTokens', match: true },
      { text: ' } from "./tokens";', match: false },
    ]);
  });

  it('moves the ranges with the indentation it strips', () => {
    // The row renders the line trimmed; highlighting by the raw offsets would
    // sit one indent to the right of the match.
    const segments = lineSegments(hit({ content: '      const feeRate = 1;', ranges: [{ start: 12, end: 19 }] }));
    expect(segments).toEqual([
      { text: 'const ', match: false },
      { text: 'feeRate', match: true },
      { text: ' = 1;', match: false },
    ]);
  });

  it('renders a line with no ranges as plain text', () => {
    // A workspace server too old to send ranges still shows its results.
    expect(lineSegments(hit({ ranges: undefined }))).toEqual([
      { text: 'import { validateTokens } from "./tokens";', match: false },
    ]);
  });

  it('drops ranges that fall outside what it renders', () => {
    const segments = lineSegments(hit({ content: 'abcdef', ranges: [{ start: 4, end: 6 }] }), 3);
    expect(segments.map((s) => s.text).join('')).toBe('abc');
  });
});

describe('splitPath and totalMatches', () => {
  it('separates the file name from the folder holding it', () => {
    expect(splitPath('src/services/campaignService.ts')).toEqual({
      name: 'campaignService.ts',
      dir: 'src/services',
    });
    expect(splitPath('README.md')).toEqual({ name: 'README.md', dir: '' });
  });

  it('counts MATCHES, not matching lines', () => {
    // "4 results in 2 files" counts what was found; one line can hold several.
    expect(
      totalMatches([
        hit({ ranges: [{ start: 0, end: 3 }, { start: 8, end: 11 }] }),
        hit({ line: 20 }),
        hit({ line: 30, ranges: [] }),
      ]),
    ).toBe(4);
  });
});

describe('SearchPanel — reading a result set', () => {
  const props = (over: Partial<React.ComponentProps<typeof SearchPanel>> = {}) => ({
    state: {
      status: 'done' as const,
      truncated: false,
      hits: [
        hit(),
        hit({ line: 40, content: 'await validateTokens(x);', ranges: [{ start: 6, end: 20 }] }),
        hit({ file: 'src/utils/meteoraUtils.ts', line: 3, content: 'export const validateTokens = 1;', ranges: [{ start: 13, end: 27 }] }),
      ],
    },
    onSearch: vi.fn(),
    onOpenHit: vi.fn(),
    ...over,
  });

  it('counts matches and files, and shows each file with its own count', () => {
    render(<SearchPanel {...props()} />);
    expect(screen.getByText('3 results in 2 files')).toBeTruthy();
    expect(screen.getByLabelText('2 matches')).toBeTruthy();
    expect(screen.getByLabelText('1 match')).toBeTruthy();
  });

  it('shows the file name and its folder separately, as a path column', () => {
    render(<SearchPanel {...props()} />);
    expect(screen.getByText('campaignService.ts')).toBeTruthy();
    expect(screen.getByText('src/services')).toBeTruthy();
  });

  it('highlights the matched text inside the line', () => {
    const { container } = render(<SearchPanel {...props()} />);
    const marks = Array.from(container.querySelectorAll('mark')).map((m) => m.textContent);
    expect(marks).toEqual(['validateTokens', 'validateTokens', 'validateTokens']);
  });

  it('opens the hit that was clicked', () => {
    const p = props();
    render(<SearchPanel {...p} />);
    fireEvent.click(screen.getAllByTitle('src/services/campaignService.ts:40')[0]!);
    expect(p.onOpenHit).toHaveBeenCalledWith(expect.objectContaining({ line: 40 }));
  });

  it('collapses one file without hiding the others', () => {
    render(<SearchPanel {...props()} />);
    fireEvent.click(screen.getByTitle('src/services/campaignService.ts'));
    expect(screen.queryByTitle('src/services/campaignService.ts:12')).toBeNull();
    expect(screen.getByTitle('src/utils/meteoraUtils.ts:3')).toBeTruthy();
  });

  it('collapses and expands every file at once', () => {
    render(<SearchPanel {...props()} />);
    fireEvent.click(screen.getByLabelText('Collapse all'));
    expect(screen.queryByTitle('src/services/campaignService.ts:12')).toBeNull();
    expect(screen.queryByTitle('src/utils/meteoraUtils.ts:3')).toBeNull();
    fireEvent.click(screen.getByLabelText('Expand all'));
    expect(screen.getByTitle('src/services/campaignService.ts:12')).toBeTruthy();
  });

  it('walks the rows with the arrow keys', () => {
    const { container } = render(<SearchPanel {...props()} />);
    const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-search-row]'));
    const list = rows[0]!.closest('div.overflow-y-auto')!;
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rows[0]);
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rows[1]);
    fireEvent.keyDown(list, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(rows[0]);
  });

  it('drops into the results with ArrowDown from the query box', () => {
    const { container } = render(<SearchPanel {...props()} />);
    const input = screen.getByLabelText('Search in project');
    input.focus();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(container.querySelector('[data-search-row]'));
  });

  it('says when results were capped rather than implying that was all of them', () => {
    render(<SearchPanel {...props({ state: { status: 'done', truncated: true, hits: [hit()] } })} />);
    expect(screen.getByText(/capped — narrow the search/)).toBeTruthy();
  });

  it('re-runs the current query from the toolbar', () => {
    const p = props();
    render(<SearchPanel {...p} />);
    fireEvent.change(screen.getByLabelText('Search in project'), { target: { value: 'validateTokens' } });
    fireEvent.click(screen.getByLabelText('Search again'));
    expect(p.onSearch).toHaveBeenCalledWith('validateTokens', {
      regex: false,
      caseSensitive: false,
      wholeWord: false,
      include: '',
      exclude: '',
    });
  });
});

describe('SearchPanel — the filter section', () => {
  const base = {
    state: { status: 'idle' as const },
    onSearch: vi.fn(),
    onOpenHit: vi.fn(),
  };

  it('keeps the include and exclude boxes out of the way until asked for', () => {
    render(<SearchPanel {...base} />);
    expect(screen.queryByLabelText('Files to include')).toBeNull();
    fireEvent.click(screen.getByLabelText('Toggle search details'));
    expect(screen.getByLabelText('Files to include')).toBeTruthy();
    expect(screen.getByLabelText('Files to exclude')).toBeTruthy();
  });

  it('says a hidden filter is still narrowing the search', () => {
    // A collapsed section that silently drops most of the results is the
    // difference between "no matches" and "no matches HERE".
    render(<SearchPanel {...base} />);
    fireEvent.click(screen.getByLabelText('Toggle search details'));
    fireEvent.change(screen.getByLabelText('Files to include'), { target: { value: '*.ts' } });
    fireEvent.click(screen.getByLabelText('Toggle search details'));
    expect(screen.getByLabelText('Show the search filters that are set')).toBeTruthy();
  });

  it('seeds the box from the editor selection when the pane asks for focus', () => {
    const { rerender } = render(<SearchPanel {...base} focusToken={0} seed="" />);
    rerender(<SearchPanel {...base} focusToken={1} seed="feeRate" />);
    const input = screen.getByLabelText('Search in project') as HTMLInputElement;
    expect(input.value).toBe('feeRate');
    expect(document.activeElement).toBe(input);
  });
});

describe('SearchPanel — states with nothing to show', () => {
  const base = { onSearch: vi.fn(), onOpenHit: vi.fn() };

  it('distinguishes "no matches" from "not searched yet"', () => {
    const { rerender } = render(<SearchPanel {...base} state={{ status: 'idle' }} />);
    expect(screen.queryByText('No matches.')).toBeNull();
    rerender(<SearchPanel {...base} state={{ status: 'done', hits: [], truncated: false }} />);
    expect(screen.getByText('No matches.')).toBeTruthy();
  });

  it('shows the reason the server refused a search', () => {
    render(<SearchPanel {...base} state={{ status: 'error', message: 'Invalid regular expression: (' }} />);
    expect(screen.getByText('Invalid regular expression: (')).toBeTruthy();
  });

  it('offers no collapse-all when there is nothing to collapse', () => {
    render(<SearchPanel {...base} state={{ status: 'searching' }} />);
    expect(screen.getByLabelText('Collapse all')).toHaveProperty('disabled', true);
  });
});
