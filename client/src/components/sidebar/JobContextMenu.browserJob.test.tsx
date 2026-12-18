// @vitest-environment jsdom
/**
 * The job row's right-click menu on another member's browser job: only that member renames,
 * pins, archives or deletes it; anyone with the rights may still end its session.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { useAuthStore, useJobStore, useProjectStore } from '@runhq/ui';
import type { Job } from '@runhq/server-protocol';
import { JobContextMenu } from './JobContextMenu';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => ({ endSession: 'End session' } as Record<string, string>)[key] ?? key }),
}));

const job = (browserOf: string | null, status = 'working') =>
  ({ id: 'job-a', serverId: 'ws', projectId: 'p', name: 'Export invoices', status, browserOf, createdAt: 1, updatedAt: 1 }) as unknown as Job;

function open(j: Job) {
  useJobStore.setState({ jobs: new Map([[j.id, j]]) } as never);
  render(<JobContextMenu target={{ x: 10, y: 10, jobId: j.id, name: j.name ?? '', status: j.status }} onClose={vi.fn()} onRename={vi.fn()} />);
}

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u_me' } } as never);
  useProjectStore.setState({ projects: new Map() } as never);
});
afterEach(() => cleanup());

describe('JobContextMenu — a job using a member’s own browser', () => {
  it('another member’s: End session only', () => {
    open(job('u_charlie'));
    for (const name of ['Rename', 'Pin', 'Archive']) expect(screen.queryByRole('button', { name }), name).toBeNull();
    expect(screen.getByRole('button', { name: 'End session' })).toBeTruthy();
  });

  it('another member’s, ended: no Delete', () => {
    open(job('u_charlie', 'completed'));
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });

  it('the member’s own: everything', () => {
    open(job('u_me'));
    for (const name of ['Rename', 'Pin', 'Archive', 'End session']) expect(screen.getByRole('button', { name }), name).toBeTruthy();
  });
});
