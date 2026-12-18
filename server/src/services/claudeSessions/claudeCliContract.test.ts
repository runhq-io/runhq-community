import { describe, it, expect } from 'vitest';
import { compareVersions, describeVersionDrift, parseClaudeVersion, VALIDATED_CLAUDE_VERSIONS } from './claudeCliContract.js';

describe('claude CLI version drift', () => {
  it('parses the CLI version line and orders versions numerically', () => {
    expect(parseClaudeVersion('2.1.266 (Claude Code)\n')).toBe('2.1.266');
    expect(compareVersions('2.1.10', '2.1.9')).toBeGreaterThan(0);
    expect(compareVersions('2.1.266', '2.1.266')).toBe(0);
    expect([...VALIDATED_CLAUDE_VERSIONS]).toEqual([...VALIDATED_CLAUDE_VERSIONS].sort(compareVersions));
  });
  it('says so, specifically, when the installed CLI is ahead of what was verified', () => {
    expect(describeVersionDrift({ installed: '2.1.266', validated: '2.1.266', newerThanValidated: false })).toBeNull();
    expect(describeVersionDrift({ installed: '2.2.0', validated: '2.1.266', newerThanValidated: true })).toMatch(/2\.2\.0 is newer than 2\.1\.266/);
    expect(describeVersionDrift({ installed: null, validated: '2.1.266', newerThanValidated: false })).toMatch(/could not read/);
  });
});
