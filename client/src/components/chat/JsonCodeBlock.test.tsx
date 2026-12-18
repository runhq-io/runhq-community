// @vitest-environment jsdom

import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { JsonCodeBlock, normalizeMarkdownCodeSource, summarizeJsonSource } from './JsonCodeBlock';

describe('summarizeJsonSource', () => {
  it('summarizes useful object fields and strips html from long content', () => {
    const summary = summarizeJsonSource(JSON.stringify({
      title: 'How to Automate Content',
      content: '<p>If you have ever stared at a blank content calendar, this helps.</p>',
    }));

    expect(summary.summary).toBe('title: "How to Automate Content" | content: "If you have ever stared at a blank content calendar, this helps."');
    expect(summary.formatted).toContain('\n  "title": "How to Automate Content"');
  });

  it('falls back to a compact invalid-json summary', () => {
    const summary = summarizeJsonSource('{bad');
    expect(summary.summary).toBe('4 characters (invalid JSON)');
    expect(summary.formatted).toBe('{bad');
  });
});

describe('normalizeMarkdownCodeSource', () => {
  it('converts markdown code children to text and removes one trailing newline', () => {
    expect(normalizeMarkdownCodeSource(['{"ok":true}', '\n'])).toBe('{"ok":true}');
  });
});

describe('JsonCodeBlock', () => {
  afterEach(() => cleanup());

  it('renders collapsed by default with a readable summary', () => {
    render(<JsonCodeBlock source='{"title":"Daily post","content":"<p>Draft body</p>"}' />);

    const toggle = screen.getByTestId('json-code-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('JSON');
    expect(toggle.textContent).toContain('title: "Daily post"');
    expect(screen.queryByTestId('json-code-body')).toBeNull();
  });

  it('expands to formatted JSON when clicked', () => {
    render(<JsonCodeBlock source='{"title":"Daily post","content":"Draft body"}' />);

    fireEvent.click(screen.getByTestId('json-code-toggle'));

    const toggle = screen.getByTestId('json-code-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const body = screen.getByTestId('json-code-body');
    expect(body.textContent).toContain('{\n  "title": "Daily post",\n  "content": "Draft body"\n}');
  });
});
