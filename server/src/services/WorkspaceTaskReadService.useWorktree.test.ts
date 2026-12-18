import { describe, it, expect } from 'vitest';
import { WorkspaceTaskReadService } from './WorkspaceTaskReadService.js';

// The merge is a pure function of its two args, so we can exercise it directly
// off the prototype without constructing the full service (which needs config +
// API clients).
function mergeFor(useWorktree: boolean | undefined, gitBranch?: string | null) {
  const svc = Object.create(WorkspaceTaskReadService.prototype) as any;
  const canonicalTask: any = {
    id: 'ct1', serverId: 's1', title: 'T', description: null, status: 'pending',
    visibility: 'private', isPublished: true, workspaceChannelId: 'c1',
    workspaceProjectId: 'p1', upvoteCount: 0, commentsDisabled: false, type: 'regular',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    createdByType: 'member', attachments: null, sourceType: 'workspace',
    moderationStatus: 'approved', metadata: null, useWorktree,
  };
  const executionState: any = {
    todoId: 't1', canonicalTaskId: 'ct1', serverId: 's1', projectId: 'p1',
    channelId: 'c1', assignedAgentId: null, jobId: null, sortOrder: 0,
    isPinned: false, createdAt: 0, updatedAt: 0, gitBranch: gitBranch ?? null,
  };
  return svc.mergeCanonicalTaskWithExecutionState(canonicalTask, executionState);
}

describe('WorkspaceTaskReadService useWorktree mapping', () => {
  it('carries useWorktree=true through to the Todo', () => {
    expect(mergeFor(true).useWorktree).toBe(true);
  });

  it('carries useWorktree=false through to the Todo', () => {
    expect(mergeFor(false).useWorktree).toBe(false);
  });

  it('defaults useWorktree to false when the canonical task omits it', () => {
    expect(mergeFor(undefined).useWorktree).toBe(false);
  });
});

describe('WorkspaceTaskReadService gitBranch mapping', () => {
  it('carries the task’s worktree branch through to the Todo', () => {
    expect(mergeFor(true, 'ticket-ct1').gitBranch).toBe('ticket-ct1');
  });

  it('is an explicit null for a task that never got a branch', () => {
    expect(mergeFor(false).gitBranch).toBeNull();
  });
});

function mergeSource(sourceType: string) {
  const svc = Object.create(WorkspaceTaskReadService.prototype) as any;
  const canonicalTask: any = {
    id: 'ct1', serverId: 's1', title: 'T', description: null, status: 'pending', visibility: 'private', isPublished: false,
    workspaceChannelId: 'c1', workspaceProjectId: 'p1', upvoteCount: 0, commentsDisabled: false, type: 'regular',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), createdByType: 'system', attachments: null,
    sourceType, moderationStatus: 'approved', metadata: null,
  };
  const executionState: any = { todoId: 't1', canonicalTaskId: 'ct1', serverId: 's1', projectId: 'p1', channelId: 'c1', assignedAgentId: null, jobId: null, sortOrder: 0, isPinned: false, createdAt: 0, updatedAt: 0, gitBranch: null };
  return svc.mergeCanonicalTaskWithExecutionState(canonicalTask, executionState);
}

describe('WorkspaceTaskReadService sourceType mapping', () => {
  it('reads a legacy Evolve task as evolve, not native', () => {
    expect(mergeSource('evolve').sourceType).toBe('evolve');
    expect(mergeSource('widget').sourceType).toBe('widget');
    expect(mergeSource('workspace').sourceType).toBe('native');
  });
});

function mergeCategory(category: unknown) {
  const svc = Object.create(WorkspaceTaskReadService.prototype) as any;
  const canonicalTask: any = {
    id: 'ct1', serverId: 's1', title: 'T', description: null, status: 'pending', visibility: 'private', isPublished: false,
    workspaceChannelId: 'c1', workspaceProjectId: 'p1', upvoteCount: 0, commentsDisabled: false, type: 'regular',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), createdByType: 'external', attachments: null,
    sourceType: 'widget', moderationStatus: 'approved', metadata: null, category,
  };
  const executionState: any = { todoId: 't1', canonicalTaskId: 'ct1', serverId: 's1', projectId: 'p1', channelId: 'c1', assignedAgentId: null, jobId: null, sortOrder: 0, isPinned: false, createdAt: 0, updatedAt: 0, gitBranch: null };
  return svc.mergeCanonicalTaskWithExecutionState(canonicalTask, executionState);
}

describe('WorkspaceTaskReadService category mapping', () => {
  it('carries the widget ticket’s category through to the Todo', () => {
    expect(mergeCategory('bugfix').category).toBe('bugfix');
    expect(mergeCategory('improvement').category).toBe('improvement');
  });

  it('is null when the cloud sent none, or one this build does not know', () => {
    expect(mergeCategory(undefined).category).toBeNull();
    expect(mergeCategory(null).category).toBeNull();
    expect(mergeCategory('urgent').category).toBeNull();
  });
});
