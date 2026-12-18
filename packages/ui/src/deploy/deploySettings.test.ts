import { describe, it, expect } from 'vitest';
import type { DeployEnvironment } from '@runhq/server-protocol';
import { DEPLOY_ENV_COLOR_PRESETS } from '@runhq/server-protocol';
import {
  blankDeployAudit,
  deployAuditsNotStored,
  deployAuditInvalid,
  deployAuditSkillUrlInvalid,
  blankDeployEnvironment,
  deployEnvInvalid,
  deployEnvNameMissing,
  deployEnvUrlInvalid,
  deployEnvironmentsChanged,
  deployEnvironmentsFromSuggestion,
  moveDeployEnvironment,
  newDeployEnvId,
  reorderDeployEnvironments,
  structureTestsTaskDescription,
} from './deploySettings';

const env = (over: Partial<DeployEnvironment> = {}): DeployEnvironment => ({
  id: 'e1', name: 'prod', branch: 'main', command: './deploy.sh', onDeploySuccess: 'none', ...over,
});

describe('deploy settings rules', () => {
  it('mints denv_ ids', () => {
    expect(newDeployEnvId()).toMatch(/^denv_[a-z0-9]+$/);
    expect(newDeployEnvId()).not.toBe(newDeployEnvId());
  });

  it('a blank environment cycles the preset colors', () => {
    const first = blankDeployEnvironment(0);
    expect(first).toMatchObject({ name: '', branch: '', testCommand: '', command: '', onDeploySuccess: 'none', color: DEPLOY_ENV_COLOR_PRESETS[0] });
    expect(blankDeployEnvironment(DEPLOY_ENV_COLOR_PRESETS.length + 1).color).toBe(DEPLOY_ENV_COLOR_PRESETS[1]);
  });

  it('suggested environments continue the palette after the existing ones', () => {
    const rows = deployEnvironmentsFromSuggestion(
      { environments: [{ name: 'staging', branch: 'dev', command: 'make s' }, { name: 'prod', branch: 'main', command: 'make p' }] as any, confidence: 'high', rationale: '' },
      2,
    );
    expect(rows.map((r) => [r.name, r.branch, r.command, r.color])).toEqual([
      ['staging', 'dev', 'make s', DEPLOY_ENV_COLOR_PRESETS[2]],
      ['prod', 'main', 'make p', DEPLOY_ENV_COLOR_PRESETS[3]],
    ]);
  });

  it('flags what the workspace would drop on save', () => {
    expect(deployEnvNameMissing(env({ name: '  ' }))).toBe(true);
    expect(deployEnvUrlInvalid(env({ url: 'ftp://x' }))).toBe(true);
    expect(deployEnvUrlInvalid(env({ url: 'staging.example.com' }))).toBe(false);
    expect(deployEnvUrlInvalid(env({ url: '' }))).toBe(false);
    expect(deployEnvInvalid(env())).toBe(false);
    expect(deployEnvInvalid(env({ url: 'mailto:a@b' }))).toBe(true);
  });

  it('reorders and moves by priority', () => {
    const list = [env({ id: 'a' }), env({ id: 'b' }), env({ id: 'c' })];
    expect(reorderDeployEnvironments(list, ['c', 'a', 'b', 'gone']).map((e) => e.id)).toEqual(['c', 'a', 'b']);
    expect(moveDeployEnvironment(list, 'b', -1).map((e) => e.id)).toEqual(['b', 'a', 'c']);
    expect(moveDeployEnvironment(list, 'c', 1).map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect(moveDeployEnvironment(list, 'a', 1).map((e) => e.id)).toEqual(['b', 'a', 'c']);
  });

  it('detects a changed list against what is stored', () => {
    expect(deployEnvironmentsChanged([], undefined)).toBe(false);
    expect(deployEnvironmentsChanged([env()], [env()])).toBe(false);
    expect(deployEnvironmentsChanged([env({ name: 'p' })], [env()])).toBe(true);
  });

  it('briefs the structure-tests task with or without an expected layout', () => {
    expect(structureTestsTaskDescription('  colocated *.test.ts  ')).toContain('Target structure the maintainer expects:\ncolocated *.test.ts\n\n');
    expect(structureTestsTaskDescription('')).toContain('No specific structure was given');
  });
});

describe('blankDeployAudit', () => {
  it('fills a new audit from its kind preset', () => {
    const sec = blankDeployAudit('security');
    expect(sec).toMatchObject({ name: 'Security', kind: 'security', skillUrl: 'https://github.com/cloudflare/security-audit-skill', blockAt: 'high', scope: 'changes', enabled: true });
    expect(sec.id).toMatch(/^daud_[A-Za-z0-9]+$/);
    expect(sec.instructions.length).toBeGreaterThan(50);
    const custom = blankDeployAudit('custom');
    expect(deployAuditInvalid(custom)).toBe(true); // nothing to run yet
    expect(deployAuditSkillUrlInvalid({ ...custom, skillUrl: 'git@github.com:x/y' })).toBe(true);
  });
});

describe('deployAuditsNotStored', () => {
  const env = { id: 'e1', name: 'prod', branch: 'main', command: 'x', onDeploySuccess: 'none' } as DeployEnvironment;
  const audit = blankDeployAudit('security');

  it('catches an older server discarding audits', () => {
    expect(deployAuditsNotStored({ environments: [env], audits: [audit] }, { environments: [env] })).toBe(true);
  });

  it('is quiet when they came back, when none were sent, or when a current server would drop them too', () => {
    expect(deployAuditsNotStored({ environments: [env], audits: [audit] }, { environments: [env], audits: [audit] })).toBe(false);
    expect(deployAuditsNotStored({ environments: [env], audits: [] }, { environments: [env] })).toBe(false);
    expect(deployAuditsNotStored({ environments: [env] }, { environments: [env] })).toBe(false);
    expect(deployAuditsNotStored({ environments: [env], audits: [blankDeployAudit('custom')] }, { environments: [env] })).toBe(false);
    expect(deployAuditsNotStored({ environments: [env], audits: [{ ...audit, environmentIds: ['gone'] }] }, { environments: [env] })).toBe(false);
    // The last environment removed: the whole config clears, audits with it.
    expect(deployAuditsNotStored({ environments: [], audits: [audit] }, null)).toBe(false);
  });
});
