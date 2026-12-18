import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ModelCallError } from '../services/modelProvider/ModelProvider.js';
import { RecordingModel } from '../services/modelProvider/testing.js';
import { LABELING_MODEL } from './labelingModel.js';
import { generateTitleFromDescription, seedTitleFromText } from './generateTitleFromDescription.js';

describe('seedTitleFromText', () => {
  it('returns the trimmed input verbatim when ≤5 words', () => {
    expect(seedTitleFromText('  run locally  ')).toBe('run locally');
    expect(seedTitleFromText('one two three four five')).toBe('one two three four five');
  });

  it('returns the first 5 words when input is longer', () => {
    expect(seedTitleFromText('one two three four five six seven')).toBe('one two three four five');
  });

  it('treats arbitrary whitespace runs as word separators', () => {
    expect(seedTitleFromText('one\ttwo\nthree four    five six')).toBe('one two three four five');
  });
});

describe('generateTitleFromDescription', () => {
  const originalFetch = globalThis.fetch;
  const LONG = 'fix the login page bug where users cannot reset their password anymore';

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('returns the input verbatim when it is already ≤5 words and skips the AI call', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as any;
    const model = new RecordingModel(() => 'unused');

    const result = await generateTitleFromDescription('run locally', {
      model,
      anthropicApiKey: 'sk-test',
    });

    expect(result).toBe('run locally');
    expect(model.calls).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('trims input before counting words and returning verbatim', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as any;

    const result = await generateTitleFromDescription('  hello world  ', { model: null });

    expect(result).toBe('hello world');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks the server's model for a label and returns a short, non-conversational answer", async () => {
    const model = new RecordingModel(() => 'fix login password reset');

    const result = await generateTitleFromDescription(LONG, { model, authToken: 'tok' });

    expect(result).toBe('fix login password reset');
    expect(model.calls).toHaveLength(1);
    expect(model.textCalls()[0]).toMatchObject({
      role: 'labeling',
      caller: 'TitleGen',
      user: `Input: "${LONG}"\nOutput:`,
      model: LABELING_MODEL,
      maxTokens: 30,
      cacheSystem: true,
      authToken: 'tok',
    });
    expect(model.calls[0]!.system).toContain('output a short label (max 5 words)');
    expect(model.calls[0]!.context).toBeUndefined();
  });

  it('truncates AI label to 5 words when the model returned more', async () => {
    const model = new RecordingModel(() => 'fix login password reset bug for users');

    const result = await generateTitleFromDescription(LONG, { model });

    expect(result).toBe('fix login password reset bug');
  });

  it('rejects conversational AI responses and falls back to first 5 words', async () => {
    const model = new RecordingModel(() => 'Sure, here is your label!');

    const result = await generateTitleFromDescription(
      'do something complex with many words and steps required',
      { model },
    );

    expect(result).toBe('do something complex with many');
  });

  it("falls through to direct Anthropic API when the server's model gives no answer", async () => {
    const model = new RecordingModel(() => new ModelCallError('TitleGen: overloaded', 'failed', 'claude-code'));
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ content: [{ type: 'text', text: 'deploy client and server' }] }),
    });
    globalThis.fetch = fetchMock as any;

    const result = await generateTitleFromDescription(
      'deploy the latest changes for both client and server',
      { model, anthropicApiKey: 'sk-test' },
    );

    expect(result).toBe('deploy client and server');
    expect(model.calls).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.anthropic.com/v1/messages');
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ 'x-api-key': 'sk-test' });
  });

  it('returns first 5 words when no API endpoints are configured', async () => {
    const result = await generateTitleFromDescription(
      'this description has more than five words to force AI path',
      { model: null },
    );

    expect(result).toBe('this description has more than');
  });

  it('falls back to first 5 words when all AI paths fail', async () => {
    const model = new RecordingModel(() => new ModelCallError('TitleGen: network down', 'network', 'claude-code'));
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    globalThis.fetch = fetchMock as any;

    const result = await generateTitleFromDescription(
      'this description has more than five words to trigger',
      { model, anthropicApiKey: 'sk-test' },
    );

    expect(result).toBe('this description has more than');
    expect(model.calls).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('passes proxyContext on as the call\'s usage-attribution context', async () => {
    const model = new RecordingModel(() => 'short label');

    await generateTitleFromDescription(
      'a description that is sufficiently long to trigger the AI path',
      {
        model,
        proxyContext: { taskId: 't_1', taskLabel: 'My Task', agentId: 'a_1' },
      },
    );

    expect(model.calls[0]!.context).toEqual({ taskId: 't_1', taskLabel: 'My Task', agentId: 'a_1' });
  });
});
