import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateJobName, jobNameDigest, jobNameFromAnswer } from './generateJobName.js';

describe('jobNameDigest', () => {
  it('carries the starting task and the turns in order', () => {
    const digest = jobNameDigest({
      startedFrom: 'fix the login page',
      turns: [
        { role: 'user', content: 'the refresh token races' },
        { role: 'assistant', content: 'Found it: two tabs refresh at once.' },
      ],
    });
    expect(digest).toBe(
      'Started from: fix the login page\n\n' +
      'Recent conversation (oldest first):\n' +
      'Person: the refresh token races\n' +
      'Agent: Found it: two tabs refresh at once.',
    );
  });

  it('stays bounded however long the conversation is, keeping the newest turns', () => {
    const turns = Array.from({ length: 200 }, (_, i) => ({
      role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant',
      content: `turn-${i} ${'x'.repeat(5000)}`,
    }));
    const digest = jobNameDigest({ startedFrom: 'y'.repeat(10_000), turns });
    expect(digest.length).toBeLessThan(3200);
    expect(digest).toContain('turn-199');
    expect(digest).not.toContain('turn-0 ');
  });

  it('is empty when there is nothing to name from', () => {
    expect(jobNameDigest({ startedFrom: null, turns: [] })).toBe('');
    expect(jobNameDigest({ startedFrom: '  ', turns: [{ role: 'user', content: ' ' }] })).toBe('');
  });
});

describe('jobNameFromAnswer', () => {
  it('holds the answer to a bare name of at most five words', () => {
    expect(jobNameFromAnswer('Name: "fix session refresh race."')).toBe('fix session refresh race');
    expect(jobNameFromAnswer('one two three four five six seven')).toBe('one two three four five');
    expect(jobNameFromAnswer('deploy staging\nbecause the job is about…')).toBe('deploy staging');
  });

  it('refuses an answer that talks instead of naming', () => {
    expect(jobNameFromAnswer("Sure, here's a name")).toBeNull();
    expect(jobNameFromAnswer('""')).toBeNull();
  });
});

describe('generateJobName', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks the model once with the digest and returns its name', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'regenerate job names' }] })));
    vi.stubGlobal('fetch', fetchMock);
    const name = await generateJobName(
      { startedFrom: 'Untitled', turns: [{ role: 'user', content: 'add a refresh button next to the job name' }] },
      { model: null, anthropicApiKey: 'k' },
    );
    expect(name).toBe('regenerate job names');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.messages[0].content).toContain('Person: add a refresh button next to the job name');
    expect(body.max_tokens).toBeLessThanOrEqual(30);
  });

  it('does not call the model when there is nothing to name from', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await generateJobName({ startedFrom: null, turns: [] }, { model: null, anthropicApiKey: 'k' })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
