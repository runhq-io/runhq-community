import { describe, it, expect } from 'vitest';
import { makeCoderResolver, coderKindFor, isCoderTemplate } from './coderResolver.js';

function resolver(loggedInKinds: Array<'claude' | 'codex'>, claudeGatewayLive?: () => boolean, codexGatewayLive?: () => boolean) {
  const set = new Set(loggedInKinds);
  return makeCoderResolver({
    home: () => '/home',
    claudeGatewayLive,
    codexGatewayLive,
    fileExists: (p) =>
      (set.has('claude') && p === '/home/.claude/.credentials.json') ||
      (set.has('codex') && p === '/home/.codex/auth.json'),
  });
}

describe('coderResolver', () => {
  it('isLoggedIn reads each kind\'s credentials file under the account home', () => {
    expect(resolver(['codex']).isLoggedIn('codex')).toBe(true);
    expect(resolver(['codex']).isLoggedIn('claude')).toBe(false);
  });

  it('Claude is signed in while the RunHQ pool is live, with no credentials file of its own', () => {
    // On the pool the CLI runs on the gateway keys in settings.json and
    // `claude auth status` says loggedIn: true; there is no .credentials.json.
    let live = true;
    const r = resolver([], () => live);
    expect(r.isLoggedIn('claude')).toBe(true);
    expect(r.isLoggedIn('codex')).toBe(false);
    live = false;
    expect(r.isLoggedIn('claude')).toBe(false);
  });

  it('Codex is signed in while it runs on the RunHQ pool, with no auth.json of its own', () => {
    let codexOnPool = true;
    const r = resolver([], () => true, () => codexOnPool);
    expect(r.isLoggedIn('codex')).toBe(true);
    expect(r.listKinds().map((k) => k.loggedIn)).toEqual([true, true]);
    // The pool live for Claude alone (no ChatGPT account in it) does not sign Codex in.
    codexOnPool = false;
    expect(r.isLoggedIn('codex')).toBe(false);
    expect(r.isLoggedIn('claude')).toBe(true);
  });

  it('listKinds returns exactly the two CLI kinds with their login state', () => {
    expect(resolver(['claude']).listKinds()).toEqual([
      { kind: 'claude', label: 'Claude Code', loggedIn: true },
      { kind: 'codex', label: 'Codex', loggedIn: false },
    ]);
    expect(resolver(['codex']).listKinds()).toEqual([
      { kind: 'claude', label: 'Claude Code', loggedIn: false },
      { kind: 'codex', label: 'Codex', loggedIn: true },
    ]);
    expect(resolver([]).listKinds().every((k) => !k.loggedIn)).toBe(true);
  });

  it('coderKindFor / isCoderTemplate helpers', () => {
    expect(coderKindFor('codex')).toBe('codex');
    expect(coderKindFor('claude-code')).toBe('claude');
    expect(coderKindFor(null)).toBe('claude');
    expect(isCoderTemplate('claude-code-widget')).toBe(true);
    expect(isCoderTemplate('codex')).toBe(true);
    expect(isCoderTemplate('general')).toBe(false);
    expect(isCoderTemplate(null)).toBe(false);
  });
});
