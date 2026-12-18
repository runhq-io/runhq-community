// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { ChatMarkdown } from './ChatMarkdown';
import { chatProseComponents } from './chatProse';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubClipboard(writeText: (text: string) => Promise<void>) {
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(writeText) } });
  return navigator.clipboard.writeText as ReturnType<typeof vi.fn>;
}

describe('chat code blocks', () => {
  it('copies the fenced snippet exactly, without the closing newline', async () => {
    const writeText = stubClipboard(async () => {});
    render(
      <ChatMarkdown authored="model" components={chatProseComponents}>
        {'Paste this:\n\n```\nPlay Sky Racers,\n  in a browser tab.\n```\n\nThen save.'}
      </ChatMarkdown>,
    );

    fireEvent.click(screen.getByTestId('chat-code-copy'));

    await waitFor(() => expect(screen.getByTestId('chat-code-copy').getAttribute('aria-label')).toBe('Copied'));
    expect(writeText).toHaveBeenCalledWith('Play Sky Racers,\n  in a browser tab.');
  });

  it('gives each block its own button and leaves inline code alone', () => {
    stubClipboard(async () => {});
    render(
      <ChatMarkdown authored="model" components={chatProseComponents}>
        {'Run `npm test`.\n\n```sh\nnpm i\n```\n\n```ts\nconst a = 1;\n```'}
      </ChatMarkdown>,
    );
    expect(screen.getAllByTestId('chat-code-copy')).toHaveLength(2);
  });

  it('says so when the clipboard refuses', async () => {
    stubClipboard(async () => { throw new Error('denied'); });
    render(
      <ChatMarkdown authored="model" components={chatProseComponents}>
        {'```\nx\n```'}
      </ChatMarkdown>,
    );
    fireEvent.click(screen.getByTestId('chat-code-copy'));
    await waitFor(() => expect(screen.getByTestId('chat-code-copy').getAttribute('aria-label')).toBe('Copy failed'));
  });
});
