import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DEFAULT_AUTO_CLOSE_DEPLOYED_THRESHOLD_MS } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ProjectService } from './TankService.js';

describe('ProjectService deployed-session cleanup defaults', () => {
  let svc: ProjectService;
  beforeEach(() => { initDb({ path: ':memory:' }); svc = new ProjectService(getDb()); });
  afterEach(() => { closeDb(); });

  it('seeds a new project with the cleanup rule enabled', () => {
    const p = svc.create({ serverId: 'ws', name: 'P' });
    expect(svc.get(p.id)!.autoCloseDeployedJobs).toEqual({
      enabled: true,
      deployedThresholdMs: DEFAULT_AUTO_CLOSE_DEPLOYED_THRESHOLD_MS,
    });
  });

  it('keeps the rule off once the user turns it off', () => {
    const p = svc.create({ serverId: 'ws', name: 'P' });
    svc.update(p.id, { autoCloseDeployedJobs: { enabled: false, deployedThresholdMs: DEFAULT_AUTO_CLOSE_DEPLOYED_THRESHOLD_MS } });
    expect(svc.get(p.id)!.autoCloseDeployedJobs).toEqual({
      enabled: false,
      deployedThresholdMs: DEFAULT_AUTO_CLOSE_DEPLOYED_THRESHOLD_MS,
    });
  });

  it('leaves projects that predate the seeding alone (no stored config stays off)', () => {
    const p = svc.create({ serverId: 'ws', name: 'P' });
    // Clearing the column reproduces a project created before the default
    // existed: absence must keep meaning "off", never "on".
    svc.update(p.id, { autoCloseDeployedJobs: null });
    expect(svc.get(p.id)!.autoCloseDeployedJobs).toBeNull();
  });
});
