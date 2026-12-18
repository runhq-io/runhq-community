// @vitest-environment jsdom
/**
 * Newline handling in chat depends on who wrote the text:
 *
 *  - people type prose where a newline means a new line;
 *  - models emit real CommonMark and rely on soft breaks reflowing.
 *
 * These tests pin both halves of that contract.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ChatMarkdown } from './ChatMarkdown';
import { chatProseComponents } from './chatProse';

afterEach(() => cleanup());

describe('ChatMarkdown, human-authored', () => {
  it('renders a single newline as a hard line break instead of collapsing it to a space', () => {
    const { container } = render(
      <ChatMarkdown authored="human">
        {'just trying to be practical\nalice — 7:38 PM\nyes makes sense'}
      </ChatMarkdown>,
    );

    // One paragraph, but the newlines survive as <br> elements.
    const paragraph = container.querySelector('p')!;
    expect(container.querySelectorAll('p')).toHaveLength(1);
    expect(paragraph.querySelectorAll('br')).toHaveLength(2);

    // Each line is its own text node, split by a <br>. Without the break the
    // three lines arrive as one text node and the browser reflows them into a
    // single run-on line.
    const lines = Array.from(paragraph.childNodes)
      .filter((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())
      .map((n) => n.textContent);
    expect(lines).toEqual(['just trying to be practical', 'alice — 7:38 PM', 'yes makes sense']);
  });

  it('keeps blank-line-separated blocks as distinct paragraphs', () => {
    const { container } = render(
      <ChatMarkdown authored="human">
        {'like 2 worktree preview at a time"\n\nbased on this convo, implement.'}
      </ChatMarkdown>,
    );

    const paragraphs = container.querySelectorAll('p');
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0].textContent).toBe('like 2 worktree preview at a time"');
    expect(paragraphs[1].textContent).toBe('based on this convo, implement.');
  });

  it('still applies GFM: tables, strikethrough and autolinks', () => {
    const { container } = render(
      <ChatMarkdown authored="human">
        {'| a | b |\n| - | - |\n| 1 | 2 |\n\n~~gone~~ https://example.com'}
      </ChatMarkdown>,
    );

    expect(container.querySelector('table')).not.toBeNull();
    expect(container.querySelectorAll('td')).toHaveLength(2);
    expect(container.querySelector('del')?.textContent).toBe('gone');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
  });

  it('does not inject breaks into fenced code blocks', () => {
    const { container } = render(
      <ChatMarkdown authored="human">{'```\nline one\nline two\n```'}</ChatMarkdown>,
    );

    expect(container.querySelectorAll('br')).toHaveLength(0);
    expect(container.querySelector('code')?.textContent).toBe('line one\nline two\n');
  });

  it('does not split markdown lists into break-joined text', () => {
    const { container } = render(
      <ChatMarkdown authored="human">{'- first\n- second\n- third'}</ChatMarkdown>,
    );

    expect(container.querySelectorAll('li')).toHaveLength(3);
    expect(container.querySelectorAll('br')).toHaveLength(0);
  });
});

describe('ChatMarkdown, model-authored', () => {
  it('keeps CommonMark soft-break semantics so wrapped prose reflows as one paragraph', () => {
    // A model wrapping a single sentence across lines for readability. Forcing
    // <br> here would shred the paragraph into ragged lines.
    const { container } = render(
      <ChatMarkdown authored="model">
        {'The allocator serializes every request through a queue so two\nworktrees can never claim the same port block.'}
      </ChatMarkdown>,
    );

    expect(container.querySelectorAll('p')).toHaveLength(1);
    expect(container.querySelectorAll('br')).toHaveLength(0);
  });

  it('still applies GFM for model output', () => {
    const { container } = render(
      <ChatMarkdown authored="model">{'| a | b |\n| - | - |\n| 1 | 2 |\n\n~~gone~~'}</ChatMarkdown>,
    );

    expect(container.querySelector('table')).not.toBeNull();
    expect(container.querySelector('del')?.textContent).toBe('gone');
  });

  it('renders byte-identically to plain remark-gfm, so model output is untouched by this component', () => {
    // The guarantee this component owes the AI surfaces: routing model text
    // through ChatMarkdown must not change a single byte versus the bare
    // `remarkPlugins={[remarkGfm]}` these viewports used before.
    const source = [
      'Here is what I found:',
      'the allocator serializes every request through a queue so two',
      'worktrees can never claim the same port block.',
      '',
      '- first',
      '- second',
      '',
      '```ts',
      'const a = 1;',
      'const b = 2;',
      '```',
      '',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
    ].join('\n');

    const viaChatMarkdown = render(<ChatMarkdown authored="model">{source}</ChatMarkdown>).container.innerHTML;
    cleanup();
    const viaPlainGfm = render(
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{source}</ReactMarkdown>,
    ).container.innerHTML;

    expect(viaChatMarkdown).toBe(viaPlainGfm);
  });

  it('renders blank-line paragraphs, lists and code identically to human-authored text', () => {
    const source = '- first\n- second\n\npara two\n\n```\nline one\nline two\n```';
    const human = render(<ChatMarkdown authored="human">{source}</ChatMarkdown>).container.innerHTML;
    cleanup();
    const model = render(<ChatMarkdown authored="model">{source}</ChatMarkdown>).container.innerHTML;

    // The author only changes soft-break handling — nothing else about parsing.
    expect(model).toBe(human);
  });
});

describe('ChatMarkdown, presentation', () => {
  it('honours caller-supplied component overrides and className', () => {
    const { container } = render(
      <ChatMarkdown
        authored="human"
        className="text-[13px]"
        components={{ p: ({ children }: { children?: React.ReactNode }) => <p className="my-1">{children}</p> }}
      >
        {'hello'}
      </ChatMarkdown>,
    );

    expect(container.querySelector('p')?.className).toBe('my-1');
    expect(container.firstElementChild?.className).toContain('text-[13px]');
  });
});

describe('ChatMarkdown, ordered lists', () => {
  // A person answering points 3 and 4 of a reply types "3. …\n4. …"; the
  // list must keep those numbers, not be redrawn as 1 and 2.
  it.each(['human', 'model'] as const)('keeps the number a %s-authored list starts at', (authored) => {
    const { container } = render(
      <ChatMarkdown authored={authored} components={chatProseComponents}>
        {'3. yes fix it.\n4. it is my team mate'}
      </ChatMarkdown>,
    );
    const list = container.querySelector('ol')!;
    expect(list.getAttribute('start')).toBe('3');
    expect(list.querySelectorAll('li')).toHaveLength(2);
  });

  it('leaves a list that starts at 1 without a start attribute', () => {
    const { container } = render(
      <ChatMarkdown authored="human" components={chatProseComponents}>
        {'1. one\n2. two'}
      </ChatMarkdown>,
    );
    expect(container.querySelector('ol')!.hasAttribute('start')).toBe(false);
  });
});
