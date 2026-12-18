/**
 * What the agent can say about what this chat is waiting for.
 *
 * Two things are load-bearing here and are tested as such: every tool acts on
 * the room the TURN is in (and refuses, rather than guessing, when there is
 * none), and a refusal from the service comes back as an ANSWER the model can
 * correct — never as an exception that ends the turn.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { PermissionFlag } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { ChatAutomationService } from '../../services/ChatAutomationService.js';
import type { AssistantCaller, AssistantWorkspaceReads } from '../AssistantToolRegistry.js';
import { buildAutomationsModule } from './automations.js';
import { buildModules } from './index.js';
import type { AssistantModule, ModuleContext, ToolContext } from './types.js';

const SERVER_ID = 'ws_test123';
const NOW = Date.UTC(2026, 0, 1, 3, 0, 0);
const HOUR = 3_600_000;

const CALLER: AssistantCaller = { userId: 'user_1', userName: 'Alice', isOwner: false };

describe('automations module', () => {
  let service: ChatAutomationService;
  let channelId: string;
  let module: AssistantModule;
  let permitted: Set<PermissionFlag>;

  const reads = (): AssistantWorkspaceReads => ({
    serverName: () => 'Test',
    listProjects: () => [],
    getProject: () => null,
    listTasks: async () => [],
    listJobs: () => [],
    getChannel: () => null,
    roomMessages: () => [],
    memberName: () => undefined,
    hasServerPermission: () => true,
    hasChannelPermission: (_caller, _channelId, permission) => permitted.has(permission),
  });

  /** A turn's context, in a room unless one is explicitly absent. */
  const ctx = (channel: string | null = channelId): ToolContext =>
    ({
      caller: CALLER,
      authToken: null,
      reads: reads(),
      serverId: SERVER_ID,
      channelId: channel,
      unattended: false,
    }) as ToolContext;

  const run = (name: string, input: Record<string, unknown>, channel: string | null = channelId) => {
    const tool = module.tools.find((t) => t.definition.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.run(input, ctx(channel));
  };

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    channelId = new ChatChannelService(db).createChannel(SERVER_ID, 'agent-chat').id;
    service = new ChatAutomationService(db, SERVER_ID, { now: () => NOW });
    permitted = new Set<PermissionFlag>(['view_channel', 'send_messages']);
    module = buildAutomationsModule({ chatAutomationService: service });
  });

  afterEach(() => closeDb());

  // =========================================================================
  // create_chat_trigger
  // =========================================================================

  describe('create_chat_trigger', () => {
    it('arms a one-shot on a job in the chat the turn is running in', async () => {
      const result = await run('create_chat_trigger', {
        event: 'job.finished',
        jobId: 'job_a',
        instruction: 'Merge it, then deploy to staging.',
      });

      expect(result.ok).toBe(true);
      expect(result.summary).toBe('Armed: job.finished on job_a');
      const [armed] = service.list(channelId);
      expect(armed).toMatchObject({ kind: 'trigger', createdBy: 'user_1', createdByName: 'Alice', instruction: 'Merge it, then deploy to staging.' });
      expect(armed.trigger).toEqual({ event: 'job.finished', scope: { jobId: 'job_a' }, match: {}, once: true });
    });

    it('arms a standing, project-wide trigger with its match rules', async () => {
      await run('create_chat_trigger', {
        event: 'deploy.finished',
        projectId: 'p1',
        failedOnly: true,
        once: false,
        instruction: 'Open a ticket for the failure.',
      });
      expect(service.list(channelId)[0].trigger).toEqual({
        event: 'deploy.finished',
        scope: { projectId: 'p1' },
        match: { failedOnly: true },
        once: false,
      });
    });

    it('refuses when the turn is in no chat, and says where automations live', async () => {
      const result = await run('create_chat_trigger', { event: 'job.finished', jobId: 'job_a', instruction: 'x' }, null);
      expect(result.ok).toBe(false);
      expect(result.summary).toBe('No chat to arm');
      expect(result.result).toEqual({ error: expect.stringContaining('Automations belong to a chat') });
      expect(service.list(channelId)).toEqual([]);
    });

    it('takes an explicit channelId when one is given', async () => {
      const result = await run('create_chat_trigger', { event: 'job.finished', jobId: 'job_a', instruction: 'x', channelId }, null);
      expect(result.ok).toBe(true);
      expect(service.list(channelId)).toHaveLength(1);
    });

    it('refuses a caller who cannot send messages in that chat', async () => {
      permitted.delete('send_messages');
      const result = await run('create_chat_trigger', { event: 'job.finished', jobId: 'job_a', instruction: 'x' });
      expect(result).toMatchObject({ ok: false, summary: 'Permission denied' });
      expect(service.list(channelId)).toEqual([]);
    });

    it('hands a refusal back as an answer, not an exception', async () => {
      const unscoped = await run('create_chat_trigger', { event: 'job.finished', instruction: 'x' });
      expect(unscoped).toMatchObject({ ok: false, summary: 'Could not arm it' });
      expect((unscoped.result as { error: string }).error).toMatch(/must name what it is about/);

      const unknown = await run('create_chat_trigger', { event: 'job.exploded', jobId: 'job_a', instruction: 'x' });
      expect((unknown.result as { error: string }).error).toMatch(/Unknown trigger event/);
    });
  });

  // =========================================================================
  // create_chat_schedule
  // =========================================================================

  describe('create_chat_schedule', () => {
    it('arms a cron in a timezone', async () => {
      const result = await run('create_chat_schedule', { cron: '0 9 * * 1-5', timezone: 'Europe/London', instruction: 'Post the digest.' });
      expect(result.ok).toBe(true);
      expect(service.list(channelId)[0].schedule).toEqual({ cron: '0 9 * * 1-5', timezone: 'Europe/London' });
    });

    it('takes an instant as epoch milliseconds OR as ISO-8601', async () => {
      await run('create_chat_schedule', { runAt: NOW + HOUR, instruction: 'Check on it.' });
      expect(service.list(channelId)[0].schedule).toEqual({ runAt: NOW + HOUR });

      await run('create_chat_schedule', { runAt: new Date(NOW + 2 * HOUR).toISOString(), instruction: 'Check again.' });
      expect(service.list(channelId).map((a) => a.schedule?.runAt)).toEqual(expect.arrayContaining([NOW + HOUR, NOW + 2 * HOUR]));
    });

    it('bounds a repeating schedule with a window given either way round', async () => {
      await run('create_chat_schedule', {
        cron: '0 9 * * *',
        timezone: 'UTC',
        startsAt: new Date(NOW + HOUR).toISOString(),
        endsAt: NOW + 30 * 24 * HOUR,
        instruction: 'Daily for a month.',
      });
      expect(service.list(channelId)[0].schedule).toEqual({
        cron: '0 9 * * *',
        timezone: 'UTC',
        startsAt: NOW + HOUR,
        endsAt: NOW + 30 * 24 * HOUR,
      });
    });

    it('refuses a time it cannot read, rather than guessing at one', async () => {
      const result = await run('create_chat_schedule', { runAt: 'tomorrow-ish', instruction: 'x' });
      expect(result.ok).toBe(false);
      expect((result.result as { error: string }).error).toMatch(/epoch milliseconds or an ISO-8601 time/);
      expect(service.list(channelId)).toEqual([]);
    });

    it('passes the service\'s own refusals through', async () => {
      const both = await run('create_chat_schedule', { cron: '0 9 * * *', runAt: NOW + HOUR, instruction: 'x' });
      expect((both.result as { error: string }).error).toMatch(/it has both/);

      const past = await run('create_chat_schedule', { runAt: NOW - HOUR, instruction: 'x' });
      expect((past.result as { error: string }).error).toMatch(/must be in the future/);
    });

    it('refuses when the turn is in no chat', async () => {
      const result = await run('create_chat_schedule', { cron: '0 9 * * *', instruction: 'x' }, null);
      expect(result).toMatchObject({ ok: false, summary: 'No chat to arm' });
    });
  });

  // =========================================================================
  // list_chat_automations
  // =========================================================================

  describe('list_chat_automations', () => {
    it('reads back what the chat is waiting for, and what went wrong last time', async () => {
      await run('create_chat_trigger', { event: 'job.finished', jobId: 'job_a', instruction: 'Merge it.' });
      const [armed] = service.list(channelId);
      service.recordFire(armed.id, { firedAt: NOW, error: 'the chat was busy', fired: false });

      const result = await run('list_chat_automations', {});
      expect(result.ok).toBe(true);
      expect(result.summary).toBe('1 armed on this chat');
      expect((result.result as { automations: unknown[] }).automations[0]).toMatchObject({
        id: armed.id,
        kind: 'trigger',
        waitingFor: 'job.finished on job_a',
        instruction: 'Merge it.',
        enabled: true,
        armedBy: 'Alice',
        lastError: 'the chat was busy',
      });
    });

    it('says plainly that nothing is armed', async () => {
      const result = await run('list_chat_automations', {});
      expect(result).toMatchObject({ ok: true, summary: 'Nothing armed on this chat' });
    });

    it('refuses a chat the caller cannot see, and a turn with no chat', async () => {
      permitted.delete('view_channel');
      expect(await run('list_chat_automations', {})).toMatchObject({ ok: false, summary: 'Permission denied' });
      expect(await run('list_chat_automations', {}, null)).toMatchObject({ ok: false, summary: 'No chat to read' });
    });
  });

  // =========================================================================
  // cancel_chat_automation
  // =========================================================================

  describe('cancel_chat_automation', () => {
    const armAs = (userId: string | null) =>
      service.create(
        { channelId, kind: 'trigger', instruction: 'Merge it.', trigger: { event: 'job.finished', scope: { jobId: 'job_a' } } },
        { userId, userName: userId },
      );

    it('cancels one the caller armed', async () => {
      const armed = armAs('user_1');
      const result = await run('cancel_chat_automation', { id: armed.id });
      expect(result).toMatchObject({ ok: true, summary: 'Cancelled job.finished on job_a' });
      expect(service.list(channelId)).toEqual([]);
    });

    it('refuses one somebody else armed unless the caller manages the chat', async () => {
      const armed = armAs('user_2');
      expect(await run('cancel_chat_automation', { id: armed.id })).toMatchObject({ ok: false, summary: 'Permission denied' });
      expect(service.list(channelId)).toHaveLength(1);

      permitted.add('manage_channel');
      expect(await run('cancel_chat_automation', { id: armed.id })).toMatchObject({ ok: true });
      expect(service.list(channelId)).toEqual([]);
    });

    it('needs an id, and says so when there is no such automation', async () => {
      expect(await run('cancel_chat_automation', {})).toMatchObject({ ok: false, summary: 'Missing id' });
      expect(await run('cancel_chat_automation', { id: 'cauto_nope' })).toMatchObject({ ok: false, summary: 'Unknown automation' });
    });
  });

  // =========================================================================
  // The module itself
  // =========================================================================

  describe('readiness', () => {
    const readiness = (channel: string | null = channelId) =>
      module.readiness({ ...(ctx(channel) as object), projectId: 'p1' } as ModuleContext);

    it('says nothing is scheduled here when nothing is armed', async () => {
      const result = await readiness();
      expect(result.state).toBe('not_configured');
      expect(result.summary).toMatch(/Nothing is armed on this chat/);
      expect(result.facts).toEqual({ armed: 0, triggers: 0, schedules: 0, total: 0 });
    });

    it('names what this chat is waiting for', async () => {
      await run('create_chat_trigger', { event: 'job.finished', jobId: 'job_a', instruction: 'Merge it.' });
      await run('create_chat_schedule', { cron: '0 9 * * *', timezone: 'UTC', instruction: 'Digest.' });

      const result = await readiness();
      expect(result.state).toBe('ready');
      expect(result.summary).toContain('1 trigger and 1 schedule');
      expect(result.summary).toContain('job.finished on job_a');
      expect(result.facts).toEqual({ armed: 2, triggers: 1, schedules: 1, total: 2 });
    });

    it('does not count a spent one-shot as something the chat is still waiting for', async () => {
      await run('create_chat_trigger', { event: 'job.finished', jobId: 'job_a', instruction: 'Merge it.' });
      service.recordFire(service.list(channelId)[0].id, { firedAt: NOW });

      const result = await readiness();
      expect(result.state).toBe('not_configured');
      expect(result.facts).toEqual({ armed: 0, triggers: 0, schedules: 0, total: 1 });
    });

    it('is unavailable outside a chat, and for a chat the caller cannot see', async () => {
      expect((await readiness(null)).state).toBe('unavailable');
      permitted.delete('view_channel');
      expect((await readiness()).summary).toBe('You cannot see this chat.');
    });
  });

  it('teaches the pattern the ticket asks for, and that a fire is unattended', () => {
    expect(module.id).toBe('automations');
    expect(module.describe).toContain('unattended turn');
    const trigger = module.tools.find((t) => t.definition.name === 'create_chat_trigger')!;
    expect(trigger.definition.description).toContain('create_job');
    expect(trigger.definition.description).toContain('UNATTENDED');
    expect(trigger.definition.annotations.readOnlyHint).toBe(false);
    expect(module.tools.find((t) => t.definition.name === 'list_chat_automations')!.definition.annotations.readOnlyHint).toBe(true);
  });

  it('is built only when the store is wired', () => {
    expect(buildModules({}).map((m) => m.id)).not.toContain('automations');
    expect(buildModules({ chatAutomationService: service }).map((m) => m.id)).toContain('automations');
    expect(() => buildAutomationsModule({})).toThrow(/requires chatAutomationService/);
  });
});
