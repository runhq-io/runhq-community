/**
 * The coder job's seeded "System" task card (and the coder execution prompt)
 * are built by TaskExecutionContextService.buildTaskDetailsBlock. Widget
 * tickets carry the submitter's display name on the task (createdByName), but
 * the card historically rendered only Title/ID/Description — so a team member
 * (or the coder) looking at the Agent tab could not tell WHO submitted the
 * ticket, even though the widget chat shows it. These tests pin the reporter
 * attribution line.
 */

import { describe, it, expect } from 'vitest';
import type { Todo } from '@runhq/server-protocol';
import { TaskExecutionContextService } from './TaskExecutionContextService.js';
import type { TaskStore } from '../edition/contracts.js';

const stubStore = {} as TaskStore;
const stubDb = {} as any;

const makeTodo = (over: Partial<Todo> & { id: string; title: string }): Todo => ({
  serverId: 'srv_test',
  isPublished: true,
  channelId: 'ch_test',
  status: 'pending',
  upvotes: 0,
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  type: 'regular',
  ...over,
}) as Todo;

// No canonicalTaskId → loadContext returns the todo verbatim (no BE round-trip),
// so these exercise the render logic in isolation.
const build = (todo: Todo) =>
  new TaskExecutionContextService(stubStore, stubDb, '/tmp').buildTaskDetailsBlock(todo);

describe('TaskExecutionContextService.buildTaskDetailsBlock — reporter attribution', () => {
  it('renders the widget submitter name after the Task ID', async () => {
    const block = await build(
      makeTodo({
        id: 'task_1',
        title: 'Test ticket — please ignore',
        description: 'Submitted via the feedback widget.',
        sourceType: 'widget',
        createdByType: 'external',
        createdByName: 'p2',
      }),
    );

    expect(block).toContain('**Reported by:** p2');
    // Ordering: reporter sits between the Task ID and the Description.
    expect(block.indexOf('**Task ID:**')).toBeLessThan(block.indexOf('**Reported by:**'));
    expect(block.indexOf('**Reported by:**')).toBeLessThan(block.indexOf('## Description'));
  });

  it('omits the reporter line when no submitter name is known', async () => {
    const block = await build(
      makeTodo({
        id: 'task_2',
        title: 'Anonymous ticket',
        sourceType: 'widget',
        createdByType: 'external',
        createdByName: null,
      }),
    );

    expect(block).not.toContain('Reported by');
  });

  it('trims whitespace-only submitter names to nothing', async () => {
    const block = await build(
      makeTodo({
        id: 'task_3',
        title: 'Padded name ticket',
        createdByName: '   ',
      }),
    );

    expect(block).not.toContain('Reported by');
  });
});
