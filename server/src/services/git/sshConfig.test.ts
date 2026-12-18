import { describe, it, expect } from 'vitest';
import { parseSshHostname, resolveSshHostname } from './sshConfig.js';

describe('parseSshHostname', () => {
  it('extracts the resolved hostname from ssh -G output', () => {
    const out = [
      'host github-work',
      'hostname github.com',
      'port 22',
      'identityfile ~/.ssh/deploy_key',
    ].join('\n');
    expect(parseSshHostname(out)).toBe('github.com');
  });
  it('lowercases the hostname and ignores other keys', () => {
    expect(parseSshHostname('user git\nHostName GitHub.Com\n')).toBe('github.com');
  });
  it('returns null when no hostname line is present', () => {
    expect(parseSshHostname('port 22\nuser git\n')).toBeNull();
  });
});

describe('resolveSshHostname', () => {
  it('refuses option-like aliases (argument-injection guard) without invoking ssh', async () => {
    // A leading '-' could be read as an ssh flag; reject before exec.
    await expect(resolveSshHostname('-oProxyCommand=touch hacked')).resolves.toBeNull();
  });
  it('refuses aliases with shell-meaningful / illegal characters', async () => {
    await expect(resolveSshHostname('a b')).resolves.toBeNull();
    await expect(resolveSshHostname('a;b')).resolves.toBeNull();
    await expect(resolveSshHostname('')).resolves.toBeNull();
  });
});
