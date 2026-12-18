/**
 * The coder's ticket block carries WHEN the ticket was filed, so the agent can
 * judge staleness (reported on day X, fixed by other work on X+2). The date is
 * the canonical task's creation time — the local todo's createdAt is only when
 * this workspace first synced it.
 */
import { describe, it, expect } from 'vitest';
import type { CanonicalTask, Todo } from '@runhq/server-protocol';
import { TaskExecutionContextService, formatPromptTimestamp } from './TaskExecutionContextService.js';
import type { TaskStore } from '../edition/contracts.js';

const service = new TaskExecutionContextService({} as TaskStore, {} as any, '/tmp');

const todo = (over: Partial<Todo> = {}): Todo =>
  ({
    id: 'task_1',
    serverId: 'srv',
    title: 'Stale ticket',
    description: 'Something broke.',
    isPublished: true,
    channelId: 'ch',
    status: 'pending',
    upvotes: 0,
    sortOrder: 0,
    createdAt: Date.UTC(2026, 10, 21, 14, 3, 59),
    updatedAt: 0,
    type: 'regular',
    createdByName: 'p2',
    ...over,
  }) as Todo;

describe('formatPromptTimestamp', () => {
  it('renders an absolute UTC minute', () => {
    expect(formatPromptTimestamp(Date.UTC(2026, 10, 21, 14, 3, 59))).toBe('2026-11-21 14:03 UTC');
  });

  it('is null for a missing or invalid time', () => {
    expect(formatPromptTimestamp(undefined)).toBeNull();
    expect(formatPromptTimestamp(null)).toBeNull();
    expect(formatPromptTimestamp(0)).toBeNull();
    expect(formatPromptTimestamp(Number.NaN)).toBeNull();
  });
});

describe('TaskExecutionContextService.buildTaskDetailsBlock — creation date', () => {
  it('renders the creation date after the reporter, before the description', async () => {
    const block = await service.buildTaskDetailsBlock(todo());
    expect(block).toContain('**Created:** 2026-11-21 14:03 UTC');
    expect(block.indexOf('**Reported by:**')).toBeLessThan(block.indexOf('**Created:**'));
    expect(block.indexOf('**Created:**')).toBeLessThan(block.indexOf('## Description'));
  });

  it('omits the line when the creation time is unknown', async () => {
    const block = await service.buildTaskDetailsBlock(todo({ createdAt: 0 }));
    expect(block).not.toContain('Created:');
  });

  it('dates comments in the same absolute UTC form', async () => {
    const svc = new TaskExecutionContextService({} as TaskStore, {} as any, '/tmp');
    (svc as any).loadContext = async (t: Todo) => ({
      task: t,
      comments: [{ content: 'Still broken', createdAt: Date.UTC(2026, 10, 23, 9, 5), createdByName: 'p2', attachments: [] }],
    });
    const block = await svc.buildTaskDetailsBlock(todo());
    expect(block).toContain('- **p2** (2026-11-23 09:05 UTC): Still broken');
  });
});

describe('TaskExecutionContextService — merged creation date', () => {
  const canonical = (createdAt: string) =>
    ({ id: 'k', title: 't', status: 'pending', sourceType: 'widget', createdAt, updatedAt: createdAt }) as unknown as CanonicalTask;

  it('takes the canonical task creation time over the local sync time', () => {
    const local = todo({ createdAt: Date.UTC(2026, 10, 23) });
    const merged = (service as any).mergeTodoWithCanonicalTask(local, canonical('2026-11-01T08:00:00.000Z')) as Todo;
    expect(merged.createdAt).toBe(Date.UTC(2026, 10, 1, 8));
  });

  it('keeps the local time when the canonical one is unparseable', () => {
    const local = todo();
    const merged = (service as any).mergeTodoWithCanonicalTask(local, canonical('not-a-date')) as Todo;
    expect(merged.createdAt).toBe(local.createdAt);
  });
});
