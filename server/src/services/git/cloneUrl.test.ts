import { randomBytes } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { authedHttpsUrl, parseOwnerRepo, parseRemote, isGithubHost } from './cloneUrl.js';

/** A GitHub installation token's shape, made per run. */
const TOKEN = `ghs_${randomBytes(18).toString('hex')}`;

describe('authedHttpsUrl', () => {
  it('embeds the token in an https github url', () => {
    expect(authedHttpsUrl('https://github.com/octo/app.git', TOKEN))
      .toBe(`https://x-access-token:${TOKEN}@github.com/octo/app.git`);
  });
  it('leaves non-https urls unchanged', () => {
    expect(authedHttpsUrl('file:///tmp/repo', TOKEN)).toBe('file:///tmp/repo');
  });
});

describe('parseOwnerRepo', () => {
  it('parses https remote', () => {
    expect(parseOwnerRepo('https://github.com/octo/app.git')).toEqual({ owner: 'octo', repo: 'app' });
  });
  it('parses ssh remote', () => {
    expect(parseOwnerRepo('git@github.com:octo/app.git')).toEqual({ owner: 'octo', repo: 'app' });
  });
  it('parses tokened https and ssh-url remotes', () => {
    expect(parseOwnerRepo(`https://x-access-token:${TOKEN}@github.com/octo/app.git`)).toEqual({ owner: 'octo', repo: 'app' });
    expect(parseOwnerRepo('ssh://git@github.com/octo/app.git')).toEqual({ owner: 'octo', repo: 'app' });
  });
  it('returns null for a non-github remote', () => {
    expect(parseOwnerRepo('https://example.com/x/y.git')).toBeNull();
  });
  it('returns null for a custom SSH host alias (host-is-github decided elsewhere)', () => {
    // parseOwnerRepo is github.com-literal only — an alias can't be resolved here.
    expect(parseOwnerRepo('git@github-work:acme/widgets.git')).toBeNull();
  });
});

describe('parseRemote', () => {
  it('parses https + ssh + scp github.com remotes with their host', () => {
    expect(parseRemote('https://github.com/octo/app.git')).toEqual({ owner: 'octo', repo: 'app', host: 'github.com' });
    expect(parseRemote('ssh://git@github.com/octo/app.git')).toEqual({ owner: 'octo', repo: 'app', host: 'github.com' });
    expect(parseRemote('git@github.com:octo/app.git')).toEqual({ owner: 'octo', repo: 'app', host: 'github.com' });
  });
  it('parses a custom SSH host alias, returning the alias as host', () => {
    // The real-world bug: per-deploy-key remotes use an alias, not github.com.
    expect(parseRemote('git@github-work:acme/widgets.git')).toEqual({ owner: 'acme', repo: 'widgets', host: 'github-work' });
  });
  it('keeps owner/repo for non-github hosts so the caller can reject by host', () => {
    expect(parseRemote('https://gitlab.com/x/y.git')).toEqual({ owner: 'x', repo: 'y', host: 'gitlab.com' });
    expect(parseRemote('git@my-gitlab:x/y.git')).toEqual({ owner: 'x', repo: 'y', host: 'my-gitlab' });
  });
  it('returns null for file urls and malformed remotes', () => {
    expect(parseRemote('file:///tmp/repo')).toBeNull();
    expect(parseRemote('not a remote')).toBeNull();
    expect(parseRemote('git@github.com:onlyowner')).toBeNull();
  });
});

describe('isGithubHost', () => {
  it('is true only for literal github.com', () => {
    expect(isGithubHost('github.com')).toBe(true);
    expect(isGithubHost('GitHub.com')).toBe(true);
    expect(isGithubHost('github-work')).toBe(false);
    expect(isGithubHost('gitlab.com')).toBe(false);
  });
});
