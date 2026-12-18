/**
 * Regression: audits saved in Settings never reached the Deploy tab.
 * The workspace ran a server older than the client; it rewrote the deploy config
 * to `{ environments }` and answered success, so Save said "saved".
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DeployAudit, Project } from '@runhq/server-protocol';
import { useProjectStore } from './projectStore';
import { DEPLOY_AUDITS_NOT_STORED_MESSAGE } from '../deploy/deploySettings';

const ENV = { id: 'e1', name: 'staging', branch: 'main', command: 'deploy', onDeploySuccess: 'none' } as const;
const AUDIT: DeployAudit = { id: 'daud_s', name: 'Security', kind: 'security', instructions: 'look', scope: 'changes', blockAt: 'high', enabled: true };

const update = vi.fn();
beforeEach(() => {
  update.mockReset();
  (globalThis as any).window = { server: { projects: { update } } };
});

describe('projectStore.updateProject — audits an older server discarded', () => {
  it('rejects instead of reporting success, and still takes what the server did store', async () => {
    const stored = { id: 'p1', name: 'renamed', deployConfig: { environments: [ENV] } } as unknown as Project;
    update.mockResolvedValue(stored);
    await expect(useProjectStore.getState().updateProject('p1', {
      name: 'renamed', deployConfig: { environments: [ENV], audits: [AUDIT] },
    })).rejects.toThrow(DEPLOY_AUDITS_NOT_STORED_MESSAGE);
    expect(useProjectStore.getState().projects.get('p1')).toBe(stored);
  });

  it('resolves when the server kept them', async () => {
    update.mockResolvedValue({ id: 'p1', deployConfig: { environments: [ENV], audits: [AUDIT] } });
    await expect(useProjectStore.getState().updateProject('p1', {
      deployConfig: { environments: [ENV], audits: [AUDIT] },
    })).resolves.toBeUndefined();
  });
});
