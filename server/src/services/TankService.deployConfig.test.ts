import { describe, it, expect } from 'vitest';
// sanitizeDeployConfig is module-private; a thin test hook re-exports it.
import { __sanitizeDeployConfigForTest as sanitize } from './TankService.js';

describe('sanitizeDeployConfig — testCommand', () => {
  it('keeps a trimmed testCommand alongside command', () => {
    const out = sanitize({ environments: [
      { id: 'e1', name: 'prod', branch: 'main', testCommand: '  npm test  ', command: 'npm run deploy', onDeploySuccess: 'none' },
    ] });
    expect(out?.environments[0].testCommand).toBe('npm test');
    expect(out?.environments[0].command).toBe('npm run deploy');
  });

  it('omits a blank testCommand (undefined, not empty string)', () => {
    const out = sanitize({ environments: [
      { id: 'e1', name: 'prod', branch: 'main', testCommand: '   ', command: 'deploy', onDeploySuccess: 'none' },
    ] });
    expect(out?.environments[0].testCommand).toBeUndefined();
  });

  it('omits testCommand entirely when the field is absent', () => {
    const out = sanitize({ environments: [
      { id: 'e1', name: 'prod', branch: 'main', command: 'deploy', onDeploySuccess: 'none' } as any,
    ] });
    expect(out?.environments[0]).not.toHaveProperty('testCommand');
  });
});

describe('sanitizeDeployConfig — color', () => {
  it('keeps a valid normalized hex color', () => {
    const out = sanitize({ environments: [
      { id: 'e1', name: 'prod', branch: 'main', command: 'deploy', onDeploySuccess: 'none', color: '#22D3EE' },
    ] });
    expect(out?.environments[0].color).toBe('#22d3ee');
  });

  it('expands a shorthand #rgb color', () => {
    const out = sanitize({ environments: [
      { id: 'e1', name: 'prod', branch: 'main', command: 'deploy', onDeploySuccess: 'none', color: '#0af' },
    ] });
    expect(out?.environments[0].color).toBe('#00aaff');
  });

  it('omits an invalid color (not stored)', () => {
    const out = sanitize({ environments: [
      { id: 'e1', name: 'prod', branch: 'main', command: 'deploy', onDeploySuccess: 'none', color: 'not-a-color' } as any,
    ] });
    expect(out?.environments[0]).not.toHaveProperty('color');
  });

  it('omits color entirely when the field is absent', () => {
    const out = sanitize({ environments: [
      { id: 'e1', name: 'prod', branch: 'main', command: 'deploy', onDeploySuccess: 'none' } as any,
    ] });
    expect(out?.environments[0]).not.toHaveProperty('color');
  });
});

/**
 * The write boundary upgrades legacy config in place: an older client (or a
 * config round-trip predating the field) sends `autoUpdateStatus`, and what gets
 * stored is the `onDeploySuccess` action it means — with the dead key gone.
 */
describe('sanitizeDeployConfig — onDeploySuccess', () => {
  const BASE = { id: 'e1', name: 'prod', branch: 'main', command: 'deploy' };

  it('passes each explicit action through unchanged', () => {
    for (const action of ['none', 'promote', 'promote_and_close'] as const) {
      const out = sanitize({ environments: [{ ...BASE, onDeploySuccess: action }] });
      expect(out?.environments[0].onDeploySuccess).toBe(action);
    }
  });

  it('upgrades a legacy `autoUpdateStatus: true` to promote_and_close', () => {
    const out = sanitize({ environments: [{ ...BASE, autoUpdateStatus: true }] as any });
    expect(out?.environments[0].onDeploySuccess).toBe('promote_and_close');
  });

  it('upgrades a legacy `autoUpdateStatus: false` to none', () => {
    const out = sanitize({ environments: [{ ...BASE, autoUpdateStatus: false }] as any });
    expect(out?.environments[0].onDeploySuccess).toBe('none');
  });

  it('never round-trips the dead legacy key back out', () => {
    const out = sanitize({ environments: [{ ...BASE, autoUpdateStatus: true }] as any });
    expect(out?.environments[0]).not.toHaveProperty('autoUpdateStatus');
  });

  it('defaults a missing action to the inert none', () => {
    const out = sanitize({ environments: [BASE] as any });
    expect(out?.environments[0].onDeploySuccess).toBe('none');
  });

  it('rewrites an unrecognized action to none rather than storing junk', () => {
    const out = sanitize({ environments: [{ ...BASE, onDeploySuccess: 'PROMOTE' }] as any });
    expect(out?.environments[0].onDeploySuccess).toBe('none');
  });
});

describe('sanitizeDeployConfig — url', () => {
  const env = (url: unknown) => ({ id: 'e1', name: 'prod', branch: 'main', command: 'deploy', onDeploySuccess: 'none', url }) as any;

  it('stores the site URL normalized', () => {
    expect(sanitize({ environments: [env('Staging.Acme.example/')] })?.environments[0].url).toBe('https://staging.acme.example');
  });

  it('omits a blank or invalid URL (not stored)', () => {
    expect(sanitize({ environments: [env('  ')] })?.environments[0]).not.toHaveProperty('url');
    expect(sanitize({ environments: [env('ftp://acme.example')] })?.environments[0]).not.toHaveProperty('url');
  });
});

describe('sanitizeDeployConfig — audits', () => {
  it('keeps normalized audits beside the environments, scoped to environments that exist', () => {
    const out = sanitize({
      environments: [{ id: 'e1', name: 'prod', branch: 'main', command: 'deploy', onDeploySuccess: 'none' }],
      audits: [
        { id: 'daud_a', name: 'Security', kind: 'security', instructions: 'look', scope: 'changes', blockAt: 'high', environmentIds: ['e1', 'e_gone'], enabled: true },
        { id: 'daud_b', name: '', kind: 'custom', instructions: '', scope: 'changes', blockAt: null, enabled: true },
      ],
    } as any);
    expect(out?.audits).toEqual([
      { id: 'daud_a', name: 'Security', kind: 'security', instructions: 'look', scope: 'changes', blockAt: 'high', environmentIds: ['e1'], enabled: true },
    ]);
  });

  it('omits the audits key when none survive', () => {
    const out = sanitize({ environments: [{ id: 'e1', name: 'prod', branch: 'main', command: 'deploy', onDeploySuccess: 'none' }], audits: [] } as any);
    expect(out).toEqual({ environments: [expect.objectContaining({ id: 'e1' })] });
  });
});
