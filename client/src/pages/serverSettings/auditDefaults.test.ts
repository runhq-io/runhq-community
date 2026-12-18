/**
 * The "Server default" option labels in the PR-audit selects. The point of the
 * feature is that an owner can read what an inherited setting will actually
 * run, so these tests pin both halves: a resolved value is named, and an
 * unresolvable one (no payload, or a CLI that picks its own model) is NOT
 * dressed up as a value.
 */
import { describe, it, expect } from 'vitest';
import type { ResolvedAuditDefaults } from '@runhq/server-protocol';
import {
  AUDIT_CLAUDE_EFFORT_OPTIONS,
  AUDIT_CLAUDE_MODEL_OPTIONS,
  AUDIT_CODEX_MODEL_OPTIONS,
  auditEffortDefaultLabel,
  auditEngineDefaultLabel,
  auditClaudeModelMenu,
  auditModelDefaultLabel,
} from './auditDefaults';

/** Stand-in for i18next's `t`, rendering the real en strings' shape. */
const t = (key: string, vars?: Record<string, unknown>): string => {
  const strings: Record<string, string> = {
    auditEngineDefault: 'Server default',
    auditEngineDefaultWith: 'Server default — {{value}}',
    auditModelDefault: 'Server default',
    auditModelDefaultWith: 'Server default — {{value}}',
    auditEffortDefault: 'CLI default',
    auditEffortDefaultWith: 'Server default — {{value}}',
    auditEngineAuto: 'Claude Code if signed in, else Claude API',
    auditEngineClaude: 'Claude Code (CLI)',
    auditEngineCodex: 'Codex (CLI)',
    auditEngineApi: 'Claude API (metered)',
    auditModelClaudeFable52: 'Claude Fable 5.2',
    auditModelClaudeFable51: 'Claude Fable 5.1',
    auditModelClaudeOpus55: 'Claude Opus 5.5',
    auditModelClaudeSonnet55: 'Claude Sonnet 5.5',
    auditModelClaudeFable5: 'Claude Fable 5',
    auditModelClaudeOpus48: 'Claude Opus 4.8',
    auditModelClaudeSonnet46: 'Claude Sonnet 4.6',
    auditModelCodexGpt55: 'GPT-5.5',
    auditModelCodexGpt56: 'GPT-5.6',
    auditEffortHigh: 'High',
  };
  const template = strings[key] ?? key;
  return template.replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars?.[name] ?? ''));
};

const DEFAULTS: ResolvedAuditDefaults = {
  engine: 'auto',
  claudeModel: 'claude-sonnet-5-5',
  codexModel: 'gpt-5.5',
  claudeThinkingEffort: null,
  codexThinkingEffort: null,
};

describe('auditEngineDefaultLabel', () => {
  it('names the engine an inherited setting runs', () => {
    expect(auditEngineDefaultLabel(t, DEFAULTS)).toBe('Server default — Claude Code if signed in, else Claude API');
    expect(auditEngineDefaultLabel(t, { ...DEFAULTS, engine: 'api' })).toBe('Server default — Claude API (metered)');
    expect(auditEngineDefaultLabel(t, { ...DEFAULTS, engine: 'codex' })).toBe('Server default — Codex (CLI)');
  });

  it('shows an engine this build has no label for by its wire value', () => {
    expect(auditEngineDefaultLabel(t, { ...DEFAULTS, engine: 'gpt-cli' as ResolvedAuditDefaults['engine'] }))
      .toBe('Server default — gpt-cli');
  });

  it('falls back to the bare label on a server that reports no defaults', () => {
    // Older workspace server: the payload is absent, so there is nothing to name.
    expect(auditEngineDefaultLabel(t, null)).toBe('Server default');
  });
});

describe('auditModelDefaultLabel', () => {
  it('names the model each CLI inherits', () => {
    expect(auditModelDefaultLabel(t, DEFAULTS.claudeModel, AUDIT_CLAUDE_MODEL_OPTIONS))
      .toBe('Server default — Claude Sonnet 5.5');
    expect(auditModelDefaultLabel(t, DEFAULTS.codexModel, AUDIT_CODEX_MODEL_OPTIONS))
      .toBe('Server default — GPT-5.5');
  });

  it('shows an unrecognized fleet-wide model verbatim rather than hiding it', () => {
    expect(auditModelDefaultLabel(t, 'claude-opus-9', AUDIT_CLAUDE_MODEL_OPTIONS))
      .toBe('Server default — claude-opus-9');
  });

  it('keeps the bare label when the CLI picks the model itself', () => {
    expect(auditModelDefaultLabel(t, null, AUDIT_CLAUDE_MODEL_OPTIONS)).toBe('Server default');
    expect(auditModelDefaultLabel(t, undefined, AUDIT_CLAUDE_MODEL_OPTIONS)).toBe('Server default');
  });
});

describe('auditClaudeModelMenu', () => {
  const values = (selected: Parameters<typeof auditClaudeModelMenu>[0]) =>
    auditClaudeModelMenu(selected).map((o) => t(o.labelKey));

  it('offers the current generation', () => {
    expect(values(null)).toEqual(['Claude Fable 5.2', 'Claude Opus 5.5', 'Claude Sonnet 5.5']);
    expect(values('claude-opus-5-5')).toEqual(['Claude Fable 5.2', 'Claude Opus 5.5', 'Claude Sonnet 5.5']);
  });

  it("keeps a server's saved earlier model in the menu so the select still shows it", () => {
    expect(values('claude-fable-5')).toEqual(['Claude Fable 5.2', 'Claude Opus 5.5', 'Claude Sonnet 5.5', 'Claude Fable 5']);
    expect(values('claude-fable-5-1')).toEqual(['Claude Fable 5.2', 'Claude Opus 5.5', 'Claude Sonnet 5.5', 'Claude Fable 5.1']);
  });

  it('names an inherited earlier-generation default', () => {
    expect(auditModelDefaultLabel(t, 'claude-opus-4-8', AUDIT_CLAUDE_MODEL_OPTIONS)).toBe('Server default — Claude Opus 4.8');
    expect(auditModelDefaultLabel(t, 'claude-fable-5-1', AUDIT_CLAUDE_MODEL_OPTIONS)).toBe('Server default — Claude Fable 5.1');
  });
});

describe('auditEffortDefaultLabel', () => {
  it('says the CLI decides when the server passes no effort', () => {
    expect(auditEffortDefaultLabel(t, DEFAULTS.claudeThinkingEffort, AUDIT_CLAUDE_EFFORT_OPTIONS))
      .toBe('CLI default');
    expect(auditEffortDefaultLabel(t, undefined, AUDIT_CLAUDE_EFFORT_OPTIONS)).toBe('CLI default');
  });

  it('names a server-side effort the moment one is reported', () => {
    expect(auditEffortDefaultLabel(t, 'high', AUDIT_CLAUDE_EFFORT_OPTIONS)).toBe('Server default — High');
  });
});
