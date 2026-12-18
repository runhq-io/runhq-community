// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { TerminalSearchBar } from './TerminalSearchBar';
import { DEFAULT_TERMINAL_SEARCH_OPTIONS } from './terminalSearch';

function setup(overrides: Partial<React.ComponentProps<typeof TerminalSearchBar>> = {}) {
  const props: React.ComponentProps<typeof TerminalSearchBar> = {
    query: '',
    options: DEFAULT_TERMINAL_SEARCH_OPTIONS,
    status: '',
    invalidQuery: false,
    onQueryChange: vi.fn(),
    onOptionsChange: vi.fn(),
    onFindNext: vi.fn(),
    onFindPrevious: vi.fn(),
    onClose: vi.fn(),
    focusToken: 1,
    ...overrides,
  };
  const view = render(<TerminalSearchBar {...props} />);
  const input = screen.getByRole('textbox', { name: /^find$/i }) as HTMLInputElement;
  return { ...view, props, input };
}

describe('TerminalSearchBar', () => {
  it('takes the keyboard the moment it opens', () => {
    const { input } = setup();
    expect(document.activeElement).toBe(input);
  });

  it('re-focuses and re-selects when the shortcut is pressed again', () => {
    const { rerender, props, input } = setup({ query: 'error' });
    input.blur();
    expect(document.activeElement).not.toBe(input);

    rerender(<TerminalSearchBar {...props} query="error" focusToken={2} />);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('error'.length);
  });

  it('reports typing up to the viewport', () => {
    const { props, input } = setup();
    fireEvent.change(input, { target: { value: 'npm err' } });
    expect(props.onQueryChange).toHaveBeenCalledWith('npm err');
  });

  it('steps forward on Enter and back on Shift+Enter', () => {
    const { props, input } = setup({ query: 'err' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onFindNext).toHaveBeenCalledTimes(1);
    expect(props.onFindPrevious).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(props.onFindPrevious).toHaveBeenCalledTimes(1);
    expect(props.onFindNext).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape', () => {
    const { props, input } = setup({ query: 'err' });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('re-selects rather than yielding to the browser when the shortcut is pressed inside the box', () => {
    const { props, input } = setup({ query: 'error' });
    // Ctrl+Shift+F is the shortcut on every platform, so this holds regardless
    // of what navigator.platform reports under jsdom.
    const event = new KeyboardEvent('keydown', {
      key: 'F',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(input, event);
    expect(event.defaultPrevented).toBe(true);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(input.selectionEnd).toBe('error'.length);
  });

  it('toggles each modifier without disturbing the others', () => {
    const { props } = setup({ options: { caseSensitive: false, wholeWord: true, regex: false } });
    fireEvent.click(screen.getByRole('button', { name: /match case/i }));
    expect(props.onOptionsChange).toHaveBeenCalledWith({
      caseSensitive: true,
      wholeWord: true,
      regex: false,
    });
  });

  it('marks the pressed state of each modifier', () => {
    setup({ options: { caseSensitive: true, wholeWord: false, regex: true } });
    const pressed = (name: RegExp) =>
      screen.getByRole('button', { name }).getAttribute('aria-pressed');
    expect(pressed(/match case/i)).toBe('true');
    expect(pressed(/whole word/i)).toBe('false');
    expect(pressed(/regular expression/i)).toBe('true');
  });

  it('holds Match case on and unclickable in regex mode', () => {
    // Regex search cannot run case-insensitively (the addon would lowercase the
    // pattern), so the toggle must not claim a mode the search will not use.
    const { props } = setup({ options: { caseSensitive: false, wholeWord: false, regex: true } });
    const matchCase = screen.getByRole('button', { name: /match case/i }) as HTMLButtonElement;
    expect(matchCase.getAttribute('aria-pressed')).toBe('true');
    expect(matchCase.disabled).toBe(true);
    expect(matchCase.getAttribute('title')).toMatch(/regular expression/i);

    fireEvent.click(matchCase);
    expect(props.onOptionsChange).not.toHaveBeenCalled();
  });

  it('leaves Match case alone for a literal search', () => {
    const { props } = setup({ options: { caseSensitive: false, wholeWord: false, regex: false } });
    const matchCase = screen.getByRole('button', { name: /match case/i }) as HTMLButtonElement;
    expect(matchCase.getAttribute('aria-pressed')).toBe('false');
    expect(matchCase.disabled).toBe(false);
    fireEvent.click(matchCase);
    expect(props.onOptionsChange).toHaveBeenCalledWith({
      caseSensitive: true,
      wholeWord: false,
      regex: false,
    });
  });

  it('shows the match position it was handed', () => {
    setup({ query: 'err', status: '3 of 17' });
    expect(screen.getByText('3 of 17')).toBeTruthy();
  });

  it('says the pattern is broken instead of the match count', () => {
    setup({ query: '([', status: 'No results', invalidQuery: true });
    expect(screen.getByText('Invalid regex')).toBeTruthy();
    expect(screen.queryByText('No results')).toBeNull();
  });

  it('disables stepping while there is nothing to step through', () => {
    setup({ query: '' });
    expect((screen.getByRole('button', { name: /next match/i }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /previous match/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('closes from the close button', () => {
    const { props } = setup({ query: 'err' });
    fireEvent.click(screen.getByRole('button', { name: /close find/i }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});
