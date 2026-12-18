import { describe, expect, it } from 'vitest';
import { AVATAR_FAMILIES, avatarFamily, avatarInitial } from './avatar';

describe('avatar', () => {
  it('picks a stable family, case-insensitively', () => {
    expect(avatarFamily('Alex Morgan')).toBe(avatarFamily('alex morgan'));
    expect(AVATAR_FAMILIES).toContain(avatarFamily('Jordan Lee'));
  });

  it('matches the web hash (Alex Morgan → cyan, Jordan Lee → violet)', () => {
    expect(avatarFamily('Alex Morgan')).toBe('cyan');
    expect(avatarFamily('Jordan Lee')).toBe('violet');
  });

  it('draws one upper-case letter, or ? for an empty name', () => {
    expect(avatarInitial(' alex morgan')).toBe('A');
    expect(avatarInitial('   ')).toBe('?');
  });
});
