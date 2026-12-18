import { describe, it, expect } from 'vitest';
import { humanizeOpenPrError } from './jobs.js';

describe('humanizeOpenPrError', () => {
  it('translates GitHub\'s "no commits between" 422 into an actionable message', () => {
    // The exact shape the BE proxies back from octokit for a fully-merged branch.
    const raw =
      'Validation Failed: {"resource":"PullRequest","code":"custom","message":"No commits between master and ticket-e0000029"} - https://docs.github.com/rest/pulls/pulls#create-a-pull-request';
    const msg = humanizeOpenPrError(raw);
    expect(msg).toContain('No new commits');
    expect(msg).toContain('ticket-e0000029');
    expect(msg).toContain('master');
    // None of the developer-facing envelope should leak through to the user.
    expect(msg).not.toContain('Validation Failed');
    expect(msg).not.toContain('docs.github.com');
    expect(msg).not.toContain('{');
    // The branch name must be captured *clean* — no trailing JSON punctuation
    // (`"`, `}`) bleeding in from the octokit envelope (regression: "ticket-x"}").
    expect(msg).not.toContain('"');
    expect(msg).not.toContain('}');
    expect(msg).toContain('ticket-e0000029 ');
  });

  it('unwraps GitHub\'s inner message for other validation errors', () => {
    const raw =
      'Validation Failed: {"resource":"PullRequest","code":"custom","message":"A pull request already exists for runhq-io:ticket-e0000029."} - https://docs.github.com/rest';
    expect(humanizeOpenPrError(raw)).toBe(
      'A pull request already exists for runhq-io:ticket-e0000029.',
    );
  });

  it('strips octokit\'s trailing docs URL when there is no inner message', () => {
    // Sample deliberately isn't "Not Found" — that 404 has its own actionable
    // rewrite below, so it would never reach this last-resort branch.
    expect(humanizeOpenPrError('Reference update failed - https://docs.github.com/rest')).toBe('Reference update failed');
  });

  it('does not leak GitHub HTML error pages into the PR-open warning', () => {
    const raw = [
      '<!DOCTYPE html>',
      '<!--',
      "Hello future GitHubber! I bet you're here to remove those nasty inline styles,",
      '-->',
      '<html><body>Service unavailable</body></html>',
    ].join('\n');
    const msg = humanizeOpenPrError(raw);
    expect(msg).toMatch(/unexpected HTML error page/i);
    expect(msg).toMatch(/Retry/i);
    expect(msg).not.toContain('<!DOCTYPE html>');
    expect(msg).not.toContain('Hello future GitHubber');
    expect(msg).not.toContain('<html>');
  });

  // GitHub answers 404 "Not Found" — not 403 — when the App installation behind
  // the call no longer exists (it was reinstalled, removed, or suspended), and
  // when the repo itself is gone or was never accessible. Passed through raw it
  // reads as "Not Found", which tells the user nothing and, worse, sits under a
  // hint telling them to push more commits — which cannot possibly help.
  it.each([
    'Not Found',
    'Not Found - https://docs.github.com/rest/pulls/pulls#create-a-pull-request',
    'HttpError: Not Found',
  ])('turns GitHub\'s bare 404 (%s) into an actionable reconnect message', (raw) => {
    const msg = humanizeOpenPrError(raw);
    expect(msg).toMatch(/reconnect/i);
    expect(msg).toMatch(/github/i);
    expect(msg).not.toBe('Not Found');
    expect(msg).not.toContain('docs.github.com');
    // Never tell the user to push — the branch is already pushed in this case.
    expect(msg).not.toMatch(/push/i);
  });

  it('does not mistake a message that merely contains the word "found"', () => {
    expect(humanizeOpenPrError('Reference already exists, branch found upstream'))
      .not.toMatch(/reconnect/i);
  });

  it('falls back to a generic message for empty/missing input', () => {
    expect(humanizeOpenPrError('')).toBe('Couldn’t open a pull request.');
    expect(humanizeOpenPrError(undefined)).toBe('Couldn’t open a pull request.');
    expect(humanizeOpenPrError(null)).toBe('Couldn’t open a pull request.');
  });
});
