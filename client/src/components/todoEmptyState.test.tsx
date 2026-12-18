import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import React from 'react';
import { TodoEmptyState } from './TodoEmptyState';

describe('TodoEmptyState', () => {
  it('renders "No tickets yet" for no-todos variant', () => {
    const html = renderToStaticMarkup(
      <TodoEmptyState variant="no-todos" onCreateTodo={() => {}} />,
    );
    expect(html).toContain('No tickets yet.');
    expect(html).toContain('New ticket');
  });

  it('omits CTA when onCreateTodo is not provided', () => {
    const html = renderToStaticMarkup(<TodoEmptyState variant="no-todos" />);
    expect(html).toContain('No tickets yet.');
    expect(html).not.toContain('New ticket');
  });

  it('renders "No tickets match" for no-matches variant', () => {
    const html = renderToStaticMarkup(
      <TodoEmptyState variant="no-matches" onClearFilters={() => {}} />,
    );
    expect(html).toContain('No tickets match.');
    expect(html).toContain('Clear filters');
  });
});

describe('TodoEmptyState: an empty tab', () => {
  it('names the tab, with nothing to clear', () => {
    const html = renderToStaticMarkup(<TodoEmptyState variant="empty-tab" tabLabel="closed" />);
    expect(html).toContain('No closed tickets.');
    expect(html).not.toContain('Clear filters');
  });
});
