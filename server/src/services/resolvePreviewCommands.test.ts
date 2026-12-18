import { describe, it, expect } from 'vitest';
import { resolvePreviewCommands, legacyCommandId } from './resolvePreviewCommands.js';

describe('resolvePreviewCommands', () => {
  it('returns [] when both fields are empty', () => {
    expect(resolvePreviewCommands('ch_a', {})).toEqual([]);
    expect(resolvePreviewCommands('ch_a', { previewStartCommand: '' })).toEqual([]);
    expect(resolvePreviewCommands('ch_a', { previewStartCommand: '   \n\t' })).toEqual([]);
    expect(resolvePreviewCommands('ch_a', { previewStartCommands: [] })).toEqual([]);
  });

  it('uses previewStartCommands when present and non-empty', () => {
    const result = resolvePreviewCommands('ch_a', {
      previewStartCommand: 'legacy cmd',
      previewStartCommands: [
        { id: 'c1', name: 'Frontend', command: 'npm run dev' },
        { id: 'c2', command: 'npm run backend' },
      ],
    });
    expect(result).toEqual([
      { id: 'c1', name: 'Frontend', command: 'npm run dev' },
      { id: 'c2', command: 'npm run backend' },
    ]);
  });

  it('filters out entries with blank commands from previewStartCommands', () => {
    const result = resolvePreviewCommands('ch_a', {
      previewStartCommands: [
        { id: 'c1', command: '   ' },
        { id: 'c2', command: 'npm run dev' },
      ],
    });
    expect(result).toEqual([{ id: 'c2', command: 'npm run dev' }]);
  });

  it('falls back to legacy previewStartCommand as a single entry when array is empty', () => {
    const result = resolvePreviewCommands('ch_a', { previewStartCommand: 'npm run dev' });
    expect(result).toHaveLength(1);
    expect(result[0].command).toBe('npm run dev');
    expect(result[0].id).toBe(legacyCommandId('ch_a'));
    expect(result[0].name).toBeUndefined();
  });

  it('falls through to legacy when array is non-empty but every entry is blank', () => {
    const result = resolvePreviewCommands('ch_a', {
      previewStartCommand: 'npm run dev',
      previewStartCommands: [{ id: 'x', command: '   ' }],
    });
    expect(result).toEqual([{ id: legacyCommandId('ch_a'), command: 'npm run dev' }]);
  });

  it('legacyCommandId is deterministic per channelId', () => {
    expect(legacyCommandId('ch_a')).toBe(legacyCommandId('ch_a'));
    expect(legacyCommandId('ch_a')).not.toBe(legacyCommandId('ch_b'));
  });

  it('prefers startingCommand coalescing in callers, not in resolver', () => {
    // Resolver is for preview-only. Agent-channel startingCommand is out of scope.
    const result = resolvePreviewCommands('ch_a', { startingCommand: 'claude' } as any);
    expect(result).toEqual([]);
  });
});
