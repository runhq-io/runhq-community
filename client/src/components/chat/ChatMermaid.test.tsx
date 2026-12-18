// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { ChatMarkdown } from './ChatMarkdown';
import { chatProseComponents } from './chatProse';
import { setTheme } from '../../lib/theme';

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(),
  render: vi.fn(),
}));
vi.mock('mermaid', () => ({ default: mermaid }));

beforeEach(() => {
  vi.clearAllMocks();
  mermaid.parse.mockResolvedValue(true);
  mermaid.render.mockResolvedValue({ svg: '<svg data-testid="diagram-svg"><g><text>A</text></g></svg>' });
});

const reply = (fence: string) => (
  <ChatMarkdown authored="model" components={chatProseComponents}>{`Here:\n\n\`\`\`mermaid\n${fence}\n\`\`\`\n`}</ChatMarkdown>
);

describe('a ```mermaid fence', () => {
  it('is drawn as its diagram, strictly sandboxed, in the page’s scheme', async () => {
    render(reply('graph TD; A-->B'));
    await waitFor(() => expect(screen.getByTestId('chat-mermaid')).toBeTruthy());
    expect(screen.getByTestId('diagram-svg')).toBeTruthy();
    expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: 'strict', startOnLoad: false, theme: 'dark' }));
    expect(mermaid.render).toHaveBeenCalledWith(expect.stringMatching(/^mermaid-/), 'graph TD; A-->B');
  });

  it('draws in the light theme on a light app theme', async () => {
    setTheme('daylight');
    try {
      render(reply('graph TD; A-->B'));
      await waitFor(() => expect(screen.getByTestId('chat-mermaid')).toBeTruthy());
      expect(mermaid.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ theme: 'default' }));
    } finally {
      setTheme('dark');
    }
  });

  it('stays the code block when it does not parse', async () => {
    mermaid.parse.mockRejectedValue(new Error('Parse error on line 1'));
    render(reply('graph TD; A-->'));
    await waitFor(() => expect(mermaid.parse).toHaveBeenCalled());
    expect(screen.queryByTestId('chat-mermaid')).toBeNull();
    expect(screen.getByText('graph TD; A-->')).toBeTruthy();
    expect(mermaid.render).not.toHaveBeenCalled();
  });

  it('leaves other fences alone', () => {
    render(<ChatMarkdown authored="model" components={chatProseComponents}>{'```ts\nconst a = 1;\n```\n'}</ChatMarkdown>);
    expect(screen.getByText('const a = 1;')).toBeTruthy();
    expect(mermaid.parse).not.toHaveBeenCalled();
  });
});
