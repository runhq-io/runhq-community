import { describe, it, expect } from 'vitest';
import { z } from 'zod/v4';
import { READ_TOOL, ACTION_TOOL } from '@runhq/server-protocol';
import { defineCapability } from './defineCapability.js';
import { refusalResult } from './refusals.js';
import { OutsiderFramingError } from './outsider.js';

const base = {
  name: 'list_things',
  group: 'tasks' as const,
  kind: 'read' as const,
  label: 'Reading things',
  description: 'Every thing in the project, newest first, for tests.',
  input: z.object({ projectId: z.string(), limit: z.number().optional() }),
  output: z.object({ things: z.array(z.object({ id: z.string() })) }),
  guards: { none: 'test capability' },
  run: async () => ({ ok: true as const, result: { things: [] }, summary: 'Read 0 things' }),
};

describe('defineCapability', () => {
  it('derives the id, the annotations and the model-facing input schema', () => {
    const cap = defineCapability(base);
    expect(cap.id).toBe('tasks.list_things');
    expect(cap.definition).toEqual({
      name: 'list_things',
      label: 'Reading things',
      description: base.description,
      annotations: READ_TOOL,
      input_schema: { type: 'object', properties: { projectId: { type: 'string' }, limit: { type: 'number' } }, required: ['projectId'] },
    });
    expect(cap.execution.where).toBe('host');
    expect(cap.guards).toEqual([]);
  });

  it('defaults unattended by kind: allowed for a read, never for an action', () => {
    expect(defineCapability(base).unattended).toBe('allowed');
    const action = defineCapability({ ...base, name: 'make_thing', kind: 'action' });
    expect(action.unattended).toBe('never');
    expect(action.definition.annotations).toEqual(ACTION_TOOL);
  });

  it('uses a pinned inputJsonSchema verbatim when one is given', () => {
    const pinned = { type: 'object' as const, properties: { projectId: { type: 'string', description: 'kept exactly' } }, required: ['projectId'] };
    expect(defineCapability({ ...base, inputJsonSchema: pinned }).definition.input_schema).toBe(pinned);
  });

  it('refuses a name the tool API would reject', () => {
    expect(() => defineCapability({ ...base, name: 'List Things' })).toThrow(/name/);
  });

  it('refuses a description too short to tell the model anything', () => {
    expect(() => defineCapability({ ...base, description: 'Things.' })).toThrow(/description/);
  });

  it('refuses an open output object, which would let undeclared fields through', () => {
    expect(() => defineCapability({ ...base, output: z.looseObject({ id: z.string() }) } as any)).toThrow(/closed/);
  });

  it('refuses an open output object inside a tuple', () => {
    expect(() => defineCapability({ ...base, output: z.object({ t: z.tuple([z.looseObject({ a: z.string() })]) }) } as any)).toThrow(/closed/);
  });

  it('refuses an open output object inside a tuple\'s rest element', () => {
    expect(() => defineCapability({ ...base, output: z.object({ t: z.tuple([z.string()], z.looseObject({ a: z.string() })) }) } as any)).toThrow(/closed/);
  });

  it('refuses an output schema JSON Schema cannot express', () => {
    expect(() => defineCapability({ ...base, output: z.object({ at: z.date() }) } as any)).toThrow(/tasks\.list_things/);
  });

  it('refuses an output schema that marks the root as outsider', () => {
    expect(() => defineCapability({ ...base, output: z.object({ things: z.array(z.string()) }).meta({ outsider: true }) } as any)).toThrow(OutsiderFramingError);
  });

  it('refuses root array of outsider items', () => {
    expect(() => defineCapability({ ...base, output: z.array(z.string()).meta({ outsider: true }) } as any)).toThrow(OutsiderFramingError);
  });

  it('refuses root nullable outsider', () => {
    expect(() => defineCapability({ ...base, output: z.string().meta({ outsider: true }).nullable() } as any)).toThrow(OutsiderFramingError);
  });

  it('refuses root union with outsider branch', () => {
    expect(() => defineCapability({ ...base, output: z.union([z.number(), z.string().meta({ outsider: true })]) } as any)).toThrow(OutsiderFramingError);
  });

  it('turns a refusal from run into a tool result with the refusal code', async () => {
    const cap = defineCapability({ ...base, run: async () => ({ ok: false as const, refusal: { code: 'not_found' as const } }) });
    const out = await (cap.execution as { run: Function }).run({ projectId: 'p' }, { unattended: false } as never);
    expect(out).toEqual(refusalResult('Reading things', { code: 'not_found' }, false));
  });
});

describe('refusalResult', () => {
  it('words a refusal for a person, and differently for a turn nobody is watching', () => {
    const attended = refusalResult('Reading revenue', { code: 'unavailable' }, false);
    const unattended = refusalResult('Reading revenue', { code: 'unavailable' }, true);
    expect(attended.ok).toBe(false);
    expect(attended.result).toMatchObject({ refusal: 'unavailable' });
    expect((unattended.result as { error: string }).error).not.toMatch(/reload/i);
    expect((attended.result as { error: string }).error).not.toBe((unattended.result as { error: string }).error);
  });

  it("prefers the guard's own message over the generic sentence", () => {
    const r = refusalResult('Reading a chat', { code: 'forbidden', message: 'You cannot view this chat.' }, false);
    expect(r.result).toEqual({ error: 'You cannot view this chat.', refusal: 'forbidden' });
  });
});
