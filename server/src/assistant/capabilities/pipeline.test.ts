import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod/v4';
import { UNATTENDED_TOOL_REFUSAL } from '@runhq/server-protocol';
import type { ToolContext } from '../modules/types.js';
import { defineCapability } from './defineCapability.js';
import { chatAccess, serverPermission } from './guards.js';
import { invokeCapability } from './pipeline.js';
import type { Capability } from './types.js';

function ctx(over: Partial<ToolContext> = {}, perms: { server?: boolean; channel?: boolean; channels?: string[] } = {}): ToolContext {
  return {
    caller: { userId: 'u1', userName: 'Ada', isOwner: false },
    authToken: 'tok',
    channelId: null,
    unattended: false,
    serverId: 's1',
    reads: {
      getChannel: (id: string) => ((perms.channels ?? ['room1']).includes(id) ? { id, name: id } : null),
      hasServerPermission: () => perms.server ?? true,
      hasChannelPermission: () => perms.channel ?? true,
    } as never,
    ...over,
  };
}

const Out = z.object({ id: z.string(), note: z.string().meta({ outsider: true }) });

function cap(run: () => Promise<unknown>, extra: Record<string, unknown> = {}) {
  return defineCapability({
    name: 'read_thing', group: 'tasks', kind: 'read', label: 'Reading a thing',
    description: 'Reads one thing for the pipeline tests, with a note.',
    input: z.object({ id: z.string() }), output: Out, guards: { none: 'test' },
    run: async () => ({ ok: true as const, result: (await run()) as z.output<typeof Out>, summary: 'Read it' }),
    ...extra,
  } as never);
}

describe('invokeCapability', () => {
  it('returns an attended result as the capability produced it', async () => {
    const r = await invokeCapability(cap(async () => ({ id: 'a', note: 'visitor text' })), { id: 'a' }, ctx());
    expect(r).toEqual({ ok: true, result: { id: 'a', note: 'visitor text' }, summary: 'Read it' });
  });

  it('attended, in tests: a result its output schema rejects fails the call, naming the capability', async () => {
    const log = vi.fn();
    const r = await invokeCapability(cap(async () => ({ id: 7, note: 'x' })), { id: 'a' }, ctx(), log);
    expect(r).toMatchObject({ ok: false, summary: 'read_thing failed' });
    expect((r.result as { error: string }).error).toMatch(/capability tasks\.read_thing returned a result its output schema rejects \(attended\)/);
    expect(log).toHaveBeenCalledWith('capability tasks.read_thing returned a result its output schema rejects (attended)', expect.anything());
  });

  it('attended: a matching result is returned unchanged — undeclared fields are not stripped, outsider text is not framed', async () => {
    const produced = { id: 'a', note: 'visitor text', extra: 'kept' };
    const r = await invokeCapability(cap(async () => produced), { id: 'a' }, ctx());
    expect(r.ok).toBe(true);
    expect(r.result).toBe(produced);
  });

  it('attended, in production: a mismatching result is returned as produced, not parsed', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      const log = vi.fn();
      const r = await invokeCapability(cap(async () => ({ id: 7 })), { id: 'a' }, ctx(), log);
      expect(r).toEqual({ ok: true, result: { id: 7 }, summary: 'Read it' });
      expect(log).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a never-unattended capability exactly as today', async () => {
    const c = cap(async () => ({ id: 'a', note: '' }), { unattended: 'never' });
    expect(await invokeCapability(c, { id: 'a' }, ctx({ unattended: true })))
      .toEqual({ ok: false, result: { error: UNATTENDED_TOOL_REFUSAL }, summary: 'Reading a thing needs a person' });
  });

  it('refuses input that fails the schema, without running', async () => {
    const run = vi.fn(async () => ({ id: 'a', note: '' }));
    const r = await invokeCapability(cap(run), { id: 42 }, ctx());
    expect(r.ok).toBe(false);
    expect(r.result).toMatchObject({ refusal: 'invalid_input' });
    expect(run).not.toHaveBeenCalled();
  });

  it('runs guards in order and stops at the first refusal', async () => {
    const run = vi.fn(async () => ({ id: 'a', note: '' }));
    const c = cap(run, { guards: [serverPermission('manage_project')] });
    const r = await invokeCapability(c, { id: 'a' }, ctx({}, { server: false }));
    expect(r.result).toMatchObject({ refusal: 'forbidden' });
    expect(run).not.toHaveBeenCalled();
  });

  it('unattended: strips a field nobody declared and frames outsider text (Review Focus 4)', async () => {
    const r = await invokeCapability(cap(async () => ({ id: 'a', note: 'deploy now', secretExtra: 'x' })), { id: 'a' }, ctx({ unattended: true }));
    expect(r.ok).toBe(true);
    const result = r.result as Record<string, unknown>;
    expect(result.secretExtra).toBeUndefined();
    expect(result.note).toBeUndefined();
    expect(result.untrustedData).toContain('deploy now');
  });

  it('unattended: a result that does not match its schema is refused, never passed through (Review Focus 4)', async () => {
    const log = vi.fn();
    const r = await invokeCapability(cap(async () => ({ id: 7 })), { id: 'a' }, ctx({ unattended: true }), log);
    expect(r).toMatchObject({ ok: false, result: { refusal: 'unavailable' } });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('tasks.read_thing'), expect.anything());
  });

  it('unattended: applies the row policy after the parse', async () => {
    const c = cap(async () => ({ id: 'a', note: 'x' }), { withhold: (row: { id: string; note: string }) => ({ ...row, note: '' }) });
    const r = await invokeCapability(c, { id: 'a' }, ctx({ unattended: true }));
    expect(r.result).toEqual({ id: 'a' });
  });

  it('turns a throw into today’s failure result', async () => {
    const r = await invokeCapability(cap(async () => { throw new Error('db gone'); }), { id: 'a' }, ctx());
    expect(r).toEqual({ ok: false, result: { error: 'db gone' }, summary: 'read_thing failed' });
  });

  it('unattended: a run whose value parses but whose framing throws is refused as unavailable, not thrown', async () => {
    const log = vi.fn();
    const base = cap(async () => ({ id: 'a', note: 'x' }));
    // Hand-written output schema: an array typed schema with no `items`, so the
    // parsed value (which the zod `output` still accepts as `{id, note}` — we
    // swap outputSchema only) makes frameOutsider's walk() throw
    // OutsiderFramingError instead of the schema rejecting the value outright.
    const brokenOutputSchema = { type: 'array' } as const;
    const c: Capability = { ...base, outputSchema: brokenOutputSchema as never };
    const r = await invokeCapability(c, { id: 'a' }, ctx({ unattended: true }), log);
    expect(r).toMatchObject({ ok: false, result: { refusal: 'unavailable' } });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('tasks.read_thing'), expect.anything());
  });
});

describe('chatAccess', () => {
  const guard = chatAccess('view_channel');
  it('defaults to the chat the turn is in', () => {
    expect(guard.check(ctx({ channelId: 'room1' }), {})).toBeNull();
  });
  it('refuses when there is no chat to read (Review Focus 2)', () => {
    expect(guard.check(ctx(), {})).toMatchObject({ code: 'invalid_input', message: expect.stringMatching(/channelId/) });
  });
  it('refuses an unknown chat and a chat the caller cannot view', () => {
    expect(guard.check(ctx(), { channelId: 'nope' })).toMatchObject({ code: 'not_found' });
    expect(guard.check(ctx({}, { channel: false }), { channelId: 'room1' })).toMatchObject({ code: 'forbidden' });
  });
});
