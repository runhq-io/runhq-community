// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { TerminalAccessoryBar } from './TerminalAccessoryBar';

function setup(overrides: Partial<React.ComponentProps<typeof TerminalAccessoryBar>> = {}) {
  const sendInput = vi.fn().mockResolvedValue({ success: true });
  const signalUserInput = vi.fn();
  (window as any).server = { terminal: { sendInput, signalUserInput } };
  const props = {
    terminalId: 'term-1',
    armNextChar: vi.fn(),
    disarmNextChar: vi.fn(),
    endTextRun: vi.fn(),
    scrollPages: vi.fn(),
    scrollToBottom: vi.fn(),
    ...overrides,
  };
  render(<TerminalAccessoryBar {...props} />);
  return { sendInput, signalUserInput, props };
}

afterEach(() => {
  delete (window as any).server;
  vi.restoreAllMocks();
});

describe('TerminalAccessoryBar', () => {
  it('closes the soft-keyboard text run before sending a key', () => {
    const endTextRun = vi.fn();
    const { sendInput } = setup({ endTextRun });
    fireEvent.click(screen.getByRole('button', { name: /^esc$/i }));
    // Pending text belongs on the line ahead of the key, and after it the
    // bridge must stop believing it owns what is there.
    expect(endTextRun).toHaveBeenCalledTimes(1);
    expect(endTextRun.mock.invocationCallOrder[0]).toBeLessThan(sendInput.mock.invocationCallOrder[0]);
  });

  it('sends Enter bytes when the Enter button is tapped', () => {
    const { sendInput } = setup();
    fireEvent.click(screen.getByRole('button', { name: /enter/i }));
    expect(sendInput).toHaveBeenCalledWith('term-1', '\r');
  });

  it('sends Esc, Tab, and arrow bytes', () => {
    const { sendInput } = setup();
    fireEvent.click(screen.getByRole('button', { name: /^esc$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^tab$/i }));
    fireEvent.click(screen.getByRole('button', { name: /up arrow/i }));
    expect(sendInput).toHaveBeenCalledWith('term-1', '\x1b');
    expect(sendInput).toHaveBeenCalledWith('term-1', '\t');
    expect(sendInput).toHaveBeenCalledWith('term-1', '\x1b[A');
  });

  it('sends Ctrl-C and Ctrl-D unconditionally (no arming required)', () => {
    const { sendInput } = setup();
    fireEvent.click(screen.getByRole('button', { name: /ctrl-c/i }));
    fireEvent.click(screen.getByRole('button', { name: /ctrl-d/i }));
    expect(sendInput).toHaveBeenCalledWith('term-1', '\x03');
    expect(sendInput).toHaveBeenCalledWith('term-1', '\x04');
  });

  it('arms sticky-Ctrl on first tap and disarms on second tap', () => {
    const { props } = setup();
    const ctrl = screen.getByRole('button', { name: /^ctrl$/i });
    fireEvent.click(ctrl);
    expect(props.armNextChar).toHaveBeenCalledTimes(1);
    expect(ctrl.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(ctrl);
    expect(props.disarmNextChar).toHaveBeenCalledTimes(1);
    expect(ctrl.getAttribute('aria-pressed')).toBe('false');
  });

  it('passes a transform to armNextChar that maps a letter to its control byte', () => {
    const { props } = setup();
    fireEvent.click(screen.getByRole('button', { name: /^ctrl$/i }));
    const transform = (props.armNextChar as any).mock.calls[0][0] as (c: string) => string;
    expect(transform('c')).toBe('\x03');
  });

  it('drives scroll callbacks for PgUp/PgDn and scroll-to-bottom', () => {
    const { props } = setup();
    fireEvent.click(screen.getByRole('button', { name: /page up/i }));
    fireEvent.click(screen.getByRole('button', { name: /page down/i }));
    fireEvent.click(screen.getByRole('button', { name: /scroll to bottom/i }));
    expect(props.scrollPages).toHaveBeenCalledWith(-1);
    expect(props.scrollPages).toHaveBeenCalledWith(1);
    expect(props.scrollToBottom).toHaveBeenCalledTimes(1);
  });

  it('uploads an attached image and inserts the returned path into the terminal', async () => {
    const { sendInput } = setup();
    const upload = vi.fn().mockResolvedValue({ success: true, path: '/tmp/x.png' });
    (window as any).server.terminal.uploadImage = upload;
    const input = screen.getByTestId('terminal-image-input') as HTMLInputElement;
    const file = new File([Uint8Array.from([137, 80])], 'shot.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() =>
      expect(upload).toHaveBeenCalledWith('term-1', expect.any(String), 'image/png')
    );
    await waitFor(() => expect(sendInput).toHaveBeenCalledWith('term-1', '/tmp/x.png'));
  });

  it('clears the armed Ctrl visual state when the one-shot transform is consumed', () => {
    const { props } = setup();
    const ctrl = screen.getByRole('button', { name: /^ctrl$/i });
    fireEvent.click(ctrl);
    expect(ctrl.getAttribute('aria-pressed')).toBe('true');
    const onConsumed = (props.armNextChar as any).mock.calls[0][1] as () => void;
    act(() => {
      onConsumed();
    });
    expect(ctrl.getAttribute('aria-pressed')).toBe('false');
  });

  it('disarms Ctrl when another key button is tapped while armed', () => {
    const { props } = setup();
    const ctrl = screen.getByRole('button', { name: /^ctrl$/i });
    fireEvent.click(ctrl);
    expect(ctrl.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /^esc$/i }));
    expect(props.disarmNextChar).toHaveBeenCalled();
    expect(ctrl.getAttribute('aria-pressed')).toBe('false');
  });
});
