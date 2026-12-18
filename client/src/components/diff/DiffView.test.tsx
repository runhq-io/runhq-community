// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { DiffView } from './DiffView';
import { parsePatch } from './parsePatch';
import type { AnchoredIssue } from './auditAnchoring';

const PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1234567..89abcde 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,3 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  ' const c = 4;',
].join('\n');

/** Code cells hold token spans, so match on the row's combined text. */
const codeCell = (text: string): HTMLElement | undefined =>
  [...document.querySelectorAll('td')].find((td) => td.textContent === text) as
    | HTMLElement
    | undefined;

describe('DiffView', () => {
  it('renders the file path header', () => {
    render(<DiffView files={parsePatch(PATCH)} />);
    expect(screen.getByText('src/app.ts')).toBeTruthy();
  });

  it('shows per-file added/deleted counts', () => {
    render(<DiffView files={parsePatch(PATCH)} />);
    expect(screen.getByText('+1')).toBeTruthy();
    expect(screen.getByText('−1')).toBeTruthy(); // U+2212 minus
  });

  it('renders an added line with its new line number and content', () => {
    render(<DiffView files={parsePatch(PATCH)} />);
    expect(codeCell('+const b = 3;')).toBeTruthy();
    // both old and new numbers for context, only new for the add
    expect(screen.getAllByText('2').length).toBeGreaterThan(0);
  });

  it('syntax-highlights tokens with the Files editor\'s palette colours (editor parity)', () => {
    render(<DiffView files={parsePatch(PATCH)} />);
    // jsdom cannot resolve CSS variables, so read the declared value: the
    // keyword colour of codeEditor/highlightStyle.ts.
    const keyword = [...document.querySelectorAll('span')].filter(
      (s) => s.textContent === 'const' && (s.getAttribute('style') ?? '').includes('var(--violet-300)'),
    );
    expect(keyword.length).toBeGreaterThan(0);
  });

  it('falls back to plain text for files with no known language', () => {
    const plain = PATCH.replaceAll('src/app.ts', 'LICENSE');
    render(<DiffView files={parsePatch(plain)} />);
    // unsplit single text node — getByText works directly
    expect(screen.getByText('const b = 3;')).toBeTruthy();
  });

  it('collapses a file when its header is clicked', () => {
    render(<DiffView files={parsePatch(PATCH)} />);
    expect(codeCell('+const b = 3;')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /src\/app\.ts/ }));
    expect(codeCell('+const b = 3;')).toBeUndefined();
  });

  it('renders a "binary file" notice with no code rows', () => {
    const binary = parsePatch(
      [
        'diff --git a/img.png b/img.png',
        'new file mode 100644',
        'index 0000000..abc1234',
        'Binary files /dev/null and b/img.png differ',
      ].join('\n'),
    );
    render(<DiffView files={binary} />);
    expect(screen.getByText(/binary file/i)).toBeTruthy();
  });

  it('renders an empty-state when there are no files', () => {
    render(<DiffView files={[]} />);
    expect(screen.getByText(/no file changes/i)).toBeTruthy();
  });
});

describe('DiffView audit annotations', () => {
  const files = parsePatch(PATCH); // single file src/app.ts, new lines 1..3
  const inline: AnchoredIssue[] = [
    { issue: { severity: 'major', title: 'Null deref here', detail: 'token may be null', file: 'src/app.ts', line: 2 },
      fileIndex: 0, line: 2, placement: 'inline' },
  ];
  const banner: AnchoredIssue[] = [
    { issue: { severity: 'minor', title: 'File-wide nit', detail: 'rename this module', file: 'src/app.ts', line: null },
      fileIndex: 0, line: null, placement: 'banner' },
  ];

  it('renders an inline annotation under its anchored line', () => {
    render(<DiffView files={files} anchored={inline} />);
    expect(screen.getByText('Null deref here')).toBeTruthy();
    expect(screen.getByText('token may be null')).toBeTruthy();
  });

  it('renders a file-level banner for an unanchored issue', () => {
    render(<DiffView files={files} anchored={banner} />);
    expect(screen.getByText('File-wide nit')).toBeTruthy();
  });

  it('renders identically (no annotations) when anchored is omitted', () => {
    render(<DiffView files={files} />);
    expect(screen.queryByText('Null deref here')).toBeNull();
  });
});
