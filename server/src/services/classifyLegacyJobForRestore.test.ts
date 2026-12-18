import { describe, it, expect, vi } from 'vitest';
import { classifyLegacyJobForRestore } from './classifyLegacyJobForRestore.js';

describe('classifyLegacyJobForRestore', () => {
  it('classifies a legacy unflagged job as untrusted when the BE reports widget origin', async () => {
    const resolveSourceType = vi.fn(async () => 'widget' as const);
    const result = await classifyLegacyJobForRestore({ untrusted: false, todoId: 'todo-1' }, resolveSourceType);
    expect(result).toEqual({ untrusted: true, classificationFailed: false });
    expect(resolveSourceType).toHaveBeenCalledWith('todo-1');
  });

  it('leaves a legacy unflagged job trusted when the BE reports native origin', async () => {
    const resolveSourceType = vi.fn(async () => 'native' as const);
    const result = await classifyLegacyJobForRestore({ untrusted: false, todoId: 'todo-1' }, resolveSourceType);
    expect(result).toEqual({ untrusted: false, classificationFailed: false });
  });

  it('FAILS CLOSED when the BE returns null (unknown origin) — must not be treated as native', async () => {
    const resolveSourceType = vi.fn(async () => null);
    const result = await classifyLegacyJobForRestore({ untrusted: false, todoId: 'todo-1' }, resolveSourceType);
    // null means the canonical task is missing/unresolvable — genuinely
    // UNKNOWN, not "confirmed native". The caller must skip restoring this
    // job's terminal, same as a thrown lookup.
    expect(result.classificationFailed).toBe(true);
    expect(result.untrusted).toBe(false);
  });

  it('FAILS CLOSED: reports classificationFailed=true when the BE lookup rejects, and does not flip untrusted', async () => {
    const resolveSourceType = vi.fn(async () => {
      throw new Error('BE unreachable');
    });
    const result = await classifyLegacyJobForRestore({ untrusted: false, todoId: 'todo-1' }, resolveSourceType);
    expect(result.classificationFailed).toBe(true);
    // Falls back to the session's own (unflagged) value — the caller is
    // expected to skip restoring this job's terminal entirely on failure,
    // NOT to trust this returned `untrusted` value as "safe to restore".
    expect(result.untrusted).toBe(false);
  });

  it('does not call resolveSourceType (and never fails) for an already-untrusted job', async () => {
    const resolveSourceType = vi.fn(async () => {
      throw new Error('should never be called');
    });
    const result = await classifyLegacyJobForRestore({ untrusted: true, todoId: 'todo-1' }, resolveSourceType);
    expect(result).toEqual({ untrusted: true, classificationFailed: false });
    expect(resolveSourceType).not.toHaveBeenCalled();
  });

  it('does not call resolveSourceType (and never fails) for a job with no todoId', async () => {
    const resolveSourceType = vi.fn(async () => {
      throw new Error('should never be called');
    });
    const result = await classifyLegacyJobForRestore({ untrusted: false, todoId: null }, resolveSourceType);
    expect(result).toEqual({ untrusted: false, classificationFailed: false });
    expect(resolveSourceType).not.toHaveBeenCalled();
  });

  it('does not call resolveSourceType for a job with an undefined todoId', async () => {
    const resolveSourceType = vi.fn(async () => {
      throw new Error('should never be called');
    });
    const result = await classifyLegacyJobForRestore({ untrusted: false }, resolveSourceType);
    expect(result).toEqual({ untrusted: false, classificationFailed: false });
    expect(resolveSourceType).not.toHaveBeenCalled();
  });

  it('classifies a legacy unflagged job as untrusted when the BE reports an Evolve task', async () => {
    const result = await classifyLegacyJobForRestore({ untrusted: false, todoId: 'todo-1' }, vi.fn(async () => 'evolve' as const));
    expect(result).toEqual({ untrusted: true, classificationFailed: false });
  });
});
