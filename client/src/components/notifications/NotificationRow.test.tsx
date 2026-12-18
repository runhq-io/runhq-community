// @vitest-environment jsdom
/**
 * The row's pill is the only place the bell says WHAT happened. Every event
 * type that isn't explicitly mapped falls through to a green "Completed", so a
 * new event type silently mislabels itself until it gets a branch here — these
 * cases pin the tone buckets (informational blue / your-turn amber / broken red
 * / finished green) so that regression is caught rather than shipped.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { NotificationWire } from '@runhq/server-protocol';
import { NotificationRow } from './NotificationRow';

const notification = (over: Partial<NotificationWire> = {}): NotificationWire => ({
  id: 'n1',
  user_id: 'u1',
  server_id: 's1',
  server_name: 'Alpha',
  project_id: 'p1',
  project_name: 'Web App',
  task_id: 't1',
  task_title: 'Fix login',
  channel_id: 'c1',
  job_id: 'j1',
  event_type: 'completed',
  read_at: null,
  archived_at: null,
  created_at: new Date().toISOString(),
  ...over,
} as NotificationWire);

const renderRow = (over: Partial<NotificationWire> = {}) => {
  const view = render(
    <MemoryRouter>
      <NotificationRow n={notification(over)} />
    </MemoryRouter>,
  );
  // Scoped to THIS render's container: one test renders several rows, and a
  // document-wide query would then match every pill on the page.
  const pill = within(view.container).getByText(
    /^(Completed|Ready for review|Needs you|Deployed|Deploy failed|Post scheduled|Mentioned you|Preview free|Preview taken|Waiting on you|New ticket)$/,
  );
  return { ...view, pill };
};

describe('NotificationRow pill', () => {
  it('labels an autoposted marketing post "Post scheduled"', () => {
    const { pill } = renderRow({
      event_type: 'marketing_post_scheduled',
      task_title: 'A post about Acme goes out at 3:40pm to 2 destinations — review it',
    });
    expect(pill.textContent).toBe('Post scheduled');
  });

  it('gives that post the informational tone, not success green or error red', () => {
    const { pill } = renderRow({ event_type: 'marketing_post_scheduled' });
    expect(pill.className).toContain('text-sky-200');
    expect(pill.className).not.toContain('emerald');
    expect(pill.className).not.toContain('rose');
  });

  it('still renders the full sentence as the row title', () => {
    renderRow({
      event_type: 'marketing_post_scheduled',
      task_title: 'A post about Acme goes out at 3:40pm to 2 destinations — review it',
    });
    expect(
      screen.getByText('A post about Acme goes out at 3:40pm to 2 destinations — review it'),
    ).toBeTruthy();
  });

  it('labels a new widget ticket "New ticket", in the informational tone, under its title', () => {
    const { pill } = renderRow({ event_type: 'widget_ticket', job_id: null, task_title: 'Export spins forever' });
    expect(pill.textContent).toBe('New ticket');
    expect(pill.className).toContain('text-sky-200');
    expect(screen.getByText('Export spins forever')).toBeTruthy();
  });

  it('leaves the existing buckets alone', () => {
    expect(renderRow({ event_type: 'deploy_failed' }).pill.className).toContain('text-rose-300');
    expect(renderRow({ event_type: 'need_help' }).pill.className).toContain('text-amber-300');
    expect(renderRow({ event_type: 'completed' }).pill.className).toContain('text-emerald-300');
  });
});
