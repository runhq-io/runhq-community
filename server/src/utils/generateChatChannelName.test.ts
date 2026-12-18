/**
 * The namer behind an agent chat's name: what it accepts from the model,
 * what it refuses, and what it does with a message no channel name can hold.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ModelCallError } from '../services/modelProvider/ModelProvider.js';
import { RecordingModel } from '../services/modelProvider/testing.js';
import { generateChatChannelName } from './generateChatChannelName.js';
import { LABELING_MODEL } from './labelingModel.js';

const answering = (text: string) => new RecordingModel(() => text);
const LONG_ENOUGH = 'a message long enough to be worth naming';

describe('generateChatChannelName', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("names the subject of a message whose first words say nothing about it", async () => {
    const message = 'so why are we still not seeing any user activity logged? i thought you said you implemented the runhq sdk??';
    const model = answering('missing-sdk-activity-logging');

    const name = await generateChatChannelName(message, { model, authToken: 'tok' });

    expect(name).toBe('missing-sdk-activity-logging');
    expect(model.textCalls()).toHaveLength(1);
    expect(model.textCalls()[0]).toMatchObject({
      role: 'labeling',
      caller: 'ChatName',
      user: `Message: "${message}"\nName:`,
      model: LABELING_MODEL,
      maxTokens: 24,
      authToken: 'tok',
    });
    expect(model.calls[0]!.system).toContain('You name chat channels.');
  });

  it('holds the answer to the channel-name rule, whatever shape the model returned', async () => {
    expect(await generateChatChannelName(LONG_ENOUGH, { model: answering('"Missing SDK Activity Logging!"') }))
      .toBe('missing-sdk-activity-logging');
  });

  it('takes the first line when the model adds one of its own', async () => {
    expect(await generateChatChannelName('배포 상태 알려줘', { model: answering('deploy-status\nThis chat is about the deploy.') })).toBe('deploy-status');
  });

  it('cuts an over-long answer at a word boundary within the limit', async () => {
    const name = await generateChatChannelName(LONG_ENOUGH, { model: answering('missing-sdk-user-activity-logging-on-crazygames') });
    expect(name).toBe('missing-sdk-user-activity');
  });

  it('keeps no name when the model answered the message instead of naming it', async () => {
    expect(await generateChatChannelName(LONG_ENOUGH, { model: answering("Sure, here's a name for your chat!") })).toBeNull();
  });

  it('keeps no name when the answer holds no word a channel name can keep', async () => {
    expect(await generateChatChannelName(LONG_ENOUGH, { model: answering('배포 상태') })).toBeNull();
  });

  it('keeps no name when no model answers, and never throws', async () => {
    const model = new RecordingModel(() => new ModelCallError('ChatName: network down', 'network', 'claude-code'));
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    globalThis.fetch = fetchMock as any;
    expect(await generateChatChannelName(LONG_ENOUGH, { model, anthropicApiKey: 'sk-test' })).toBeNull();
    expect(model.calls).toHaveLength(1);
    // The direct-key fallback was asked too, and failed the same way.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks nothing when there is no model to ask, and nothing of an empty message', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as any;
    const model = answering('unused');
    expect(await generateChatChannelName('anything at all', { model: null })).toBeNull();
    expect(await generateChatChannelName('   ', { model })).toBeNull();
    expect(model.calls).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads the opening of a message, not a pasted log in full', async () => {
    const model = answering('flaky-build-logs');
    await generateChatChannelName(`the build keeps failing:\n${'x'.repeat(50_000)}`, { model });
    const user = model.calls[0]!.user;
    expect(user.length).toBeLessThan(1100);
    expect(user).toContain('the build keeps failing');
  });
});
