import { describe, expect, it } from 'vitest';
import { dropNulls, toStrictSchema } from './strictSchema.js';

describe('toStrictSchema', () => {
  it('requires every property, closes every object, and makes optional ones nullable', () => {
    const tool = {
      type: 'object',
      required: ['verdict'],
      properties: {
        verdict: { type: 'string', enum: ['pass', 'fail'] },
        note: { type: 'string', description: 'Optional.' },
        level: { type: 'string', enum: ['low', 'high'] },
        issues: {
          type: 'array',
          items: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, line: { type: 'integer' } } },
        },
      },
    };
    expect(toStrictSchema(tool)).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['verdict', 'note', 'level', 'issues'],
      properties: {
        verdict: { type: 'string', enum: ['pass', 'fail'] },
        note: { type: ['string', 'null'], description: 'Optional.' },
        level: { type: ['string', 'null'], enum: ['low', 'high', null] },
        issues: {
          type: ['array', 'null'],
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['title', 'line'],
            properties: { title: { type: 'string' }, line: { type: ['integer', 'null'] } },
          },
        },
      },
    });
  });

  it('leaves the input untouched and is stable on an already strict schema', () => {
    const tool = { type: 'object', required: ['a'], properties: { a: { type: 'string' }, b: { type: 'number' } } };
    const before = JSON.stringify(tool);
    const strict = toStrictSchema(tool);
    expect(JSON.stringify(tool)).toBe(before);
    expect(toStrictSchema(strict)).toEqual(strict);
  });

  it('closes an object that declares no properties', () => {
    expect(toStrictSchema({ type: 'object' })).toEqual({ type: 'object', properties: {}, required: [], additionalProperties: false });
  });
});

describe('dropNulls', () => {
  it('removes null properties at every depth and keeps everything else', () => {
    expect(dropNulls({ a: null, b: 0, c: '', d: false, e: { f: null, g: [{ h: null, i: 1 }, null] } }))
      .toEqual({ b: 0, c: '', d: false, e: { g: [{ i: 1 }, null] } });
  });
});
