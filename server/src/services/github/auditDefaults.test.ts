/**
 * The inherit-ladder every `null` PR-audit setting falls through, which the
 * settings UI now labels its "Server default" options with. A drift here is a
 * UI that names one engine/model while the audit runs another, so the ladder is
 * pinned rather than left to the two call sites to agree on.
 */
import { describe, it, expect } from 'vitest';
import {
  FALLBACK_AUDIT_ENGINE,
  resolveAuditDefaults,
  resolveAutoAuditEngine,
  resolveDefaultAuditEngine,
  resolveDefaultCliAuditModel,
} from './auditDefaults.js';
import {
  DEFAULT_CLAUDE_CLI_AUDIT_MODEL,
  DEFAULT_CODEX_CLI_AUDIT_MODEL,
} from './CliAuditEngine.js';

describe('resolveDefaultAuditEngine', () => {
  it("falls back to 'auto' when RUNHQ_AUDIT_ENGINE is unset", () => {
    expect(resolveDefaultAuditEngine({})).toBe('auto');
    expect(FALLBACK_AUDIT_ENGINE).toBe('auto');
  });

  it('uses the configured engine when one is set', () => {
    expect(resolveDefaultAuditEngine({ auditEngine: 'codex' })).toBe('codex');
    expect(resolveDefaultAuditEngine({ auditEngine: 'claude' })).toBe('claude');
    expect(resolveDefaultAuditEngine({ auditEngine: 'api' })).toBe('api');
  });
});

describe('resolveAutoAuditEngine', () => {
  const none = { claude: false, codex: false };

  it('runs on Claude Code when the workspace is signed in to it, with or without RunHQ AI', () => {
    expect(resolveAutoAuditEngine({ claude: true, codex: false }, true)).toBe('claude');
    expect(resolveAutoAuditEngine({ claude: true, codex: true }, false)).toBe('claude');
  });

  it('runs on RunHQ AI when Claude Code is not signed in and the plan has it', () => {
    expect(resolveAutoAuditEngine(none, true)).toBe('api');
    // A metered API review, not a Codex one, is what a paid workspace got before.
    expect(resolveAutoAuditEngine({ claude: false, codex: true }, true)).toBe('api');
  });

  it('without RunHQ AI, runs on Codex when that is what is signed in', () => {
    expect(resolveAutoAuditEngine({ claude: false, codex: true }, false)).toBe('codex');
  });

  it("without RunHQ AI and with nothing signed in, stays on the server's model, which names the missing sign-in", () => {
    expect(resolveAutoAuditEngine(none, false)).toBe('api');
  });
});

describe('resolveDefaultCliAuditModel', () => {
  it('pins each CLI to its own audit model when RUNHQ_AUDIT_CLI_MODEL is unset', () => {
    expect(resolveDefaultCliAuditModel('claude', {})).toBe(DEFAULT_CLAUDE_CLI_AUDIT_MODEL);
    expect(resolveDefaultCliAuditModel('codex', {})).toBe(DEFAULT_CODEX_CLI_AUDIT_MODEL);
    // `getEnvOptional` reports an unset var as null, not undefined.
    expect(resolveDefaultCliAuditModel('claude', { auditCliModel: null })).toBe(DEFAULT_CLAUDE_CLI_AUDIT_MODEL);
  });

  it('reports an explicitly empty RUNHQ_AUDIT_CLI_MODEL as "no name to show"', () => {
    // Empty means "pass no --model and take the CLI's own default" — the server
    // genuinely does not know what that resolves to, so it must not claim one.
    expect(resolveDefaultCliAuditModel('claude', { auditCliModel: '' })).toBeNull();
    expect(resolveDefaultCliAuditModel('codex', { auditCliModel: '' })).toBeNull();
  });

  it('applies a fleet-wide model override to both CLIs', () => {
    expect(resolveDefaultCliAuditModel('claude', { auditCliModel: 'claude-opus-4-8' })).toBe('claude-opus-4-8');
    expect(resolveDefaultCliAuditModel('codex', { auditCliModel: 'claude-opus-4-8' })).toBe('claude-opus-4-8');
  });
});

describe('resolveAuditDefaults', () => {
  it('reports the whole fallback set for an unconfigured server', () => {
    expect(resolveAuditDefaults({})).toEqual({
      engine: 'auto',
      claudeModel: DEFAULT_CLAUDE_CLI_AUDIT_MODEL,
      codexModel: DEFAULT_CODEX_CLI_AUDIT_MODEL,
      claudeThinkingEffort: null,
      codexThinkingEffort: null,
    });
  });

  it('reports the configured engine and model override', () => {
    expect(resolveAuditDefaults({ auditEngine: 'claude', auditCliModel: 'gpt-5.6-sol' })).toEqual({
      engine: 'claude',
      claudeModel: 'gpt-5.6-sol',
      codexModel: 'gpt-5.6-sol',
      claudeThinkingEffort: null,
      codexThinkingEffort: null,
    });
  });

  it('never invents a thinking effort — no effort flag is passed without an override', () => {
    const defaults = resolveAuditDefaults({ auditEngine: 'codex' });
    expect(defaults.claudeThinkingEffort).toBeNull();
    expect(defaults.codexThinkingEffort).toBeNull();
  });
});
