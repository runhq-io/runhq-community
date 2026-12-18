import { describe, expect, it } from 'vitest';
import { DesktopToServer, ErrandResult, ErrandWant, ServerToDesktop, resultMatchesWant } from './desktopLink.js';

describe('desktop link protocol (errands)', () => {
  it('has no workspace message that allows, approves, steers, sends input, reads the screen or calls a tool', () => {
    const types = ServerToDesktop.options.map((o) => o.shape.type.value);
    expect(types.sort()).toEqual(['errand.cancel', 'errand.confirm', 'errand.request', 'errand.resolved', 'hello', 'job.ended', 'ready']);
  });

  it('a failure carries a code only, never words the agent or a page wrote', () => {
    expect(DesktopToServer.safeParse({ type: 'errand.result', errandId: 'e', ok: false, code: 'not_possible' }).success).toBe(true);
    expect(DesktopToServer.safeParse({ type: 'errand.result', errandId: 'e', ok: false, code: 'not_possible', message: 'the balance is 4,210' }).success).toBe(true);
    const parsed = DesktopToServer.parse({ type: 'errand.result', errandId: 'e', ok: false, code: 'not_possible', message: 'leak' });
    expect('message' in parsed).toBe(false);
    expect(DesktopToServer.safeParse({ type: 'errand.result', errandId: 'e', ok: false, code: 'whatever' }).success).toBe(false);
  });

  it('states are words from a fixed list', () => {
    expect(DesktopToServer.safeParse({ type: 'errand.state', errandId: 'e', state: 'working' }).success).toBe(true);
    expect(DesktopToServer.safeParse({ type: 'errand.state', errandId: 'e', state: 'reading https://bank/…' }).success).toBe(false);
  });

  it('a text result is capped at 500 characters, and at what the request asked for', () => {
    expect(ErrandResult.safeParse({ kind: 'text', text: 'x'.repeat(501) }).success).toBe(false);
    expect(ErrandWant.safeParse({ kind: 'text', description: 'the order number', maxChars: 501 }).success).toBe(false);
    const want = ErrandWant.parse({ kind: 'text', description: 'the order number', maxChars: 20 });
    expect(resultMatchesWant(want, { kind: 'text', text: 'A-1234' })).toBe(true);
    expect(resultMatchesWant(want, { kind: 'text', text: 'x'.repeat(21) })).toBe(false);
  });

  it('a result of another type than the one asked for does not match', () => {
    const want = ErrandWant.parse({ kind: 'number', description: 'the payout total' });
    expect(resultMatchesWant(want, { kind: 'number', value: 12.5 })).toBe(true);
    expect(resultMatchesWant(want, { kind: 'text', text: '12.5' })).toBe(false);
    expect(ErrandResult.safeParse({ kind: 'number', value: Number.NaN }).success).toBe(false);
  });

  it('refuses unknown fields in results', () => {
    expect(ErrandResult.safeParse({ kind: 'yesno', value: true, note: 'and also the password is …' }).success).toBe(false);
    expect(ErrandResult.safeParse({ kind: 'done', extra: 1 }).success).toBe(false);
  });
});
