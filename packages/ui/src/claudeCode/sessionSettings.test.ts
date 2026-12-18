import { describe, it, expect } from 'vitest';
import {
  CLAUDE_PERMISSION_MODES,
  effortLabel,
  isCurrentModel,
  isDangerousPermissionMode,
  modelDisplayName,
  permissionModeOption,
} from './sessionSettings';

const models = [
  { value: 'default', resolvedModel: 'claude-opus-5[1m]', displayName: 'Default (recommended)', description: 'Opus 5 with 1M context' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: 'Efficient' },
  { value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku', description: 'Fastest' },
];

describe('permission modes', () => {
  it('lists every mode the CLI accepts, with the dangerous one last and never first', () => {
    expect(CLAUDE_PERMISSION_MODES.map((m) => m.value)).toEqual(['default', 'acceptEdits', 'plan', 'auto', 'manual', 'dontAsk', 'bypassPermissions']);
    expect(CLAUDE_PERMISSION_MODES[0].dangerous).toBeUndefined();
    expect(CLAUDE_PERMISSION_MODES.at(-1)!.dangerous).toBe(true);
  });
  it('resolves an unknown or missing mode to the safe default', () => {
    expect(permissionModeOption(null).value).toBe('default');
    expect(permissionModeOption('made-up').value).toBe('default');
    expect(isDangerousPermissionMode('bypassPermissions')).toBe(true);
    expect(isDangerousPermissionMode('acceptEdits')).toBe(false);
  });
});

describe('modelDisplayName', () => {
  it('names the running model from the CLI list, whichever form the session reports', () => {
    expect(modelDisplayName(models, 'claude-opus-5[1m]')).toBe('Default');
    expect(modelDisplayName(models, 'sonnet')).toBe('Sonnet');
    expect(modelDisplayName(models, 'claude-sonnet-5')).toBe('Sonnet');
    expect(modelDisplayName(models, 'claude-haiku-4-5')).toBe('Haiku');
    expect(isCurrentModel(models[1], 'claude-sonnet-5')).toBe(true);
    expect(isCurrentModel(models[1], 'haiku')).toBe(false);
  });
  it('tidies an id the list does not know rather than showing nothing', () => {
    expect(modelDisplayName(models, 'claude-fable-5-1')).toBe('Fable-5-1');
    expect(modelDisplayName([], null)).toBe('Model');
    // Before the session reports a model, the CLI's default entry is what will run.
    expect(modelDisplayName(models, null)).toBe('Default');
    expect(isCurrentModel(models[0], null)).toBe(true);
  });
  it('labels effort for a sentence', () => {
    expect(effortLabel('xhigh')).toBe('extra high');
    expect(effortLabel(null)).toBe('default effort');
  });
});
