/**
 * URL policy for untrusted PR descriptions: relative targets resolve into the
 * repository (as they do on GitHub), and only GitHub's own asset hosts may load
 * images automatically.
 */
import { describe, it, expect } from 'vitest';
import {
  urlContextForPr, resolveDescriptionUrl, linkBaseFor, isLoadableImageUrl, isFollowableImageUrl,
} from './prDescriptionUrls';

const CTX = urlContextForPr('https://github.com/runhq-io/runhq/pull/419', 'master');

describe('urlContextForPr', () => {
  it('derives the repository bases from the PR URL', () => {
    expect(CTX).toEqual({
      origin: 'https://github.com',
      pageUrl: 'https://github.com/runhq-io/runhq/pull/419',
      linkBase: 'https://github.com/runhq-io/runhq/blob/master/',
      imageBase: 'https://github.com/runhq-io/runhq/raw/master/',
    });
  });

  it('supports a self-hosted GitHub instance', () => {
    expect(urlContextForPr('https://git.acme.internal/team/app/pull/3', 'main')?.origin).toBe('https://git.acme.internal');
  });

  it('keeps a slashed branch name a PATH while escaping the rest', () => {
    // `release%2F2.0` is a 404: GitHub's blob router never expands %2F back into
    // a separator, so every relative link on a PR off a slashed branch — which
    // is most of them here (`ticket-…`, `feature/x`) — would break.
    expect(urlContextForPr('https://github.com/o/r/pull/1', 'release/2.0 rc')?.linkBase)
      .toBe('https://github.com/o/r/blob/release/2.0%20rc/');
    expect(urlContextForPr('https://github.com/o/r/pull/1', 'feature/my-fix')?.imageBase)
      .toBe('https://github.com/o/r/raw/feature/my-fix/');
    expect(resolveDescriptionUrl('docs/design.md', urlContextForPr('https://github.com/o/r/pull/1', 'feature/my-fix')!.linkBase))
      .toBe('https://github.com/o/r/blob/feature/my-fix/docs/design.md');
    // …and a `?`/`#` in a ref still cannot break out into a query or fragment.
    expect(urlContextForPr('https://github.com/o/r/pull/1', 'wip/a?b#c')?.linkBase)
      .toBe('https://github.com/o/r/blob/wip/a%3Fb%23c/');
  });

  it('falls back to HEAD when no ref is known', () => {
    expect(urlContextForPr('https://github.com/o/r/pull/1', '')?.linkBase).toBe('https://github.com/o/r/blob/HEAD/');
  });

  it('returns null for anything that is not a pull-request URL', () => {
    expect(urlContextForPr('https://github.com/o/r/issues/1', 'main')).toBeNull();
    expect(urlContextForPr('not a url', 'main')).toBeNull();
    expect(urlContextForPr(undefined, 'main')).toBeNull();
  });
});

describe('linkBaseFor', () => {
  it('sends a bare anchor to the pull request’s own page, not the repo tree', () => {
    // `[Contents](#contents)` means a heading in THIS description.
    expect(resolveDescriptionUrl('#contents', linkBaseFor('#contents', CTX)))
      .toBe('https://github.com/runhq-io/runhq/pull/419#contents');
  });

  it('sends a bare query to the pull request’s own page too', () => {
    expect(resolveDescriptionUrl('?tab=checks', linkBaseFor('?tab=checks', CTX)))
      .toBe('https://github.com/runhq-io/runhq/pull/419?tab=checks');
  });

  it('sends a path into the repository', () => {
    expect(linkBaseFor('docs/a.md', CTX)).toBe(CTX!.linkBase);
  });

  it('has no base at all when the repository is unknown', () => {
    expect(linkBaseFor('#contents', null)).toBeUndefined();
  });
});

describe('resolveDescriptionUrl', () => {
  it('resolves a repository-relative link', () => {
    expect(resolveDescriptionUrl('docs/design.md', CTX!.linkBase))
      .toBe('https://github.com/runhq-io/runhq/blob/master/docs/design.md');
  });

  it('leaves absolute URLs alone', () => {
    expect(resolveDescriptionUrl('https://example.com/x', CTX!.linkBase)).toBe('https://example.com/x');
    expect(resolveDescriptionUrl('mailto:a@b.c', CTX!.linkBase)).toBe('mailto:a@b.c');
  });

  it('leaves everything alone when the repository is unknown', () => {
    expect(resolveDescriptionUrl('docs/design.md', undefined)).toBe('docs/design.md');
  });
});

describe('isLoadableImageUrl', () => {
  it('loads GitHub-hosted images', () => {
    expect(isLoadableImageUrl('https://user-images.githubusercontent.com/1/a.png', CTX)).toBe(true);
    expect(isLoadableImageUrl('https://raw.githubusercontent.com/o/r/main/a.png', CTX)).toBe(true);
    expect(isLoadableImageUrl('https://github.com/o/r/assets/1/a.png', CTX)).toBe(true);
    // A repository-relative image resolves onto the PR's own GitHub instance.
    expect(isLoadableImageUrl(resolveDescriptionUrl('docs/a.png', CTX!.imageBase), CTX)).toBe(true);
  });

  it('refuses to beacon a third-party host', () => {
    // Opening a PR must not tell a stranger's server who is reading it.
    expect(isLoadableImageUrl('https://attacker.example/one-off-id.png', CTX)).toBe(false);
    // …including hosts that merely LOOK like GitHub's.
    expect(isLoadableImageUrl('https://githubusercontent.com.attacker.example/x.png', CTX)).toBe(false);
    expect(isLoadableImageUrl('https://notgithubusercontent.com/x.png', CTX)).toBe(false);
  });

  it('refuses non-https sources', () => {
    expect(isLoadableImageUrl('http://raw.githubusercontent.com/a.png', CTX)).toBe(false);
    expect(isLoadableImageUrl('data:image/png;base64,AAAA', CTX)).toBe(false);
    expect(isLoadableImageUrl(undefined, CTX)).toBe(false);
  });

  it('still loads GitHub.com images when the repository is unknown', () => {
    expect(isLoadableImageUrl('https://user-images.githubusercontent.com/1/a.png', null)).toBe(true);
    expect(isLoadableImageUrl('docs/a.png', null)).toBe(false);
  });
});

describe('isFollowableImageUrl', () => {
  it('offers only https image URLs as something to click', () => {
    expect(isFollowableImageUrl('https://attacker.example/id.png')).toBe(true);
    // "Not loadable" never means "safe in an href": these all reach the fallback
    // anchor otherwise — react-markdown's safe-list is written for prose links.
    expect(isFollowableImageUrl('http://evil.example/x.png')).toBe(false);
    expect(isFollowableImageUrl('mailto:a@b.c')).toBe(false);
    expect(isFollowableImageUrl('irc://evil.example/x')).toBe(false);
    expect(isFollowableImageUrl('javascript:alert(1)')).toBe(false);
    expect(isFollowableImageUrl('')).toBe(false);
    expect(isFollowableImageUrl(undefined)).toBe(false);
  });
});
