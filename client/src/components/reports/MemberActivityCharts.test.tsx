// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { MemberActivityBucket, MemberCommitBucket } from '@runhq/server-protocol';
import { MemberActivityCharts } from './MemberActivityCharts';

const activity: MemberActivityBucket[] = [{
  period: '2026-10-20',
  members: [{ userId: 'u2', userName: 'p2', isAgent: false, total: 4, created: 4, completed: 0, assigned: 0, comments: 0 }],
}];
const commits: MemberCommitBucket[] = [{
  period: '2026-10-20',
  members: [{ userId: 'u1', userName: 'Admin', commits: 7 }],
}];

describe('MemberActivityCharts', () => {
  beforeEach(() => localStorage.clear());

  it('is one chart that opens on commits, and switches metric in place', () => {
    render(<MemberActivityCharts buckets={activity} commitBuckets={commits} />);
    const metric = screen.getByLabelText('Metric') as HTMLSelectElement;
    expect(metric.value).toBe('commits');
    expect(screen.getByText('Admin')).toBeTruthy();
    expect(screen.queryByText('p2')).toBeNull();

    fireEvent.change(metric, { target: { value: 'total' } });
    expect(screen.getByText('p2')).toBeTruthy();
    expect(screen.queryByText('Admin')).toBeNull();

    fireEvent.change(metric, { target: { value: 'comments' } });
    expect(screen.getByText('No comments in this time range')).toBeTruthy();
  });

  it('remembers the chart type and metric the viewer chose', () => {
    const { unmount } = render(<MemberActivityCharts buckets={activity} commitBuckets={commits} />);
    expect(screen.getByRole('button', { name: 'Bars' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Lines' }));
    fireEvent.change(screen.getByLabelText('Metric'), { target: { value: 'created' } });
    unmount();

    render(<MemberActivityCharts buckets={activity} commitBuckets={commits} />);
    expect(screen.getByRole('button', { name: 'Lines' }).getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByLabelText('Metric') as HTMLSelectElement).value).toBe('created');
  });

  it('names the projects whose commits are missing', () => {
    render(<MemberActivityCharts buckets={activity} commitBuckets={commits} unreadableProjects={['Homepage']} />);
    expect(screen.getByText(/Missing commits from Homepage/)).toBeTruthy();
  });
});
