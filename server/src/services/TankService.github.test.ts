import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ProjectService } from './TankService.js';

describe('ProjectService github link', () => {
  let svc: ProjectService;
  beforeEach(() => { initDb({ path: ':memory:' }); svc = new ProjectService(getDb()); });
  afterEach(() => { closeDb(); });

  it('round-trips a github link', () => {
    const p = svc.create({ serverId: 'ws', name: 'P' });
    expect(svc.get(p.id)!.github).toBeFalsy();

    svc.setGithubLink(p.id, {
      installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main',
      linkedAt: 1700000000000, linkedByUserId: 'user_1',
    });
    // Linking for the first time seeds all three follow-up automations ON in the
    // same write. Auto-merge is seeded only for named people (below); with none
    // named it stays OFF, and auto-sync is always an explicit opt-in.
    const linked = svc.get(p.id)!;
    expect(linked.github).toEqual({
      installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main',
      linkedAt: 1700000000000, linkedByUserId: 'user_1', autoAuditEnabled: true,
      autoFixEnabled: true, autoResolveConflictsEnabled: true,
      autoMergeEnabled: false, autoMergeUserIds: [], autoMergeAppUserIds: [], autoSyncBaseEnabled: false,
    });

    svc.clearGithubLink(p.id);
    expect(svc.get(p.id)!.github).toBeNull();
  });

  it('a first link names whose work auto-merge merges (the admins) and switches it on', () => {
    const p = svc.create({ serverId: 'ws', name: 'P' });
    svc.setGithubLink(p.id, {
      installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main',
      linkedAt: 1, linkedByUserId: 'owner_1', autoMergeUserIds: ['admin_1', 'owner_1', 'admin_1'],
    });
    expect(svc.get(p.id)!.github).toMatchObject({ autoMergeEnabled: true, autoMergeUserIds: ['admin_1', 'owner_1'] });
  });

  it('re-linking never reseeds auto-merge over what an admin set', () => {
    const p = svc.create({ serverId: 'ws', name: 'P' });
    const link = { installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedAt: 1, linkedByUserId: 'a' };
    svc.setGithubLink(p.id, { ...link, autoMergeUserIds: ['a'] });
    svc.setGithubAutoMerge(p.id, { enabled: false, userIds: [] });
    svc.setGithubLink(p.id, { ...link, autoMergeUserIds: ['a', 'b'] });
    expect(svc.get(p.id)!.github).toMatchObject({ autoMergeEnabled: false, autoMergeUserIds: [] });
  });

  it('re-linking an already-linked project preserves automations the user turned off', () => {
    const p = svc.create({ serverId: 'ws', name: 'P' });
    svc.setGithubLink(p.id, {
      installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main',
      linkedAt: 1700000000000, linkedByUserId: 'user_1',
    });
    svc.setGithubAutoFix(p.id, false);
    svc.setGithubAutoAudit(p.id, false);
    svc.setGithubAutoResolveConflicts(p.id, false);

    // e.g. `connect` re-running after a GitHub App reinstall: the link is
    // rewritten, but the defaults must NOT resurrect the user's opt-outs.
    svc.setGithubLink(p.id, {
      installationId: 9, repoOwner: 'octo', repoName: 'app', defaultBranch: 'trunk',
      linkedAt: 1700000000002, linkedByUserId: 'user_1',
    });
    const relinked = svc.get(p.id)!.github!;
    expect(relinked.installationId).toBe(9);
    expect(relinked.autoAuditEnabled).toBe(false);
    expect(relinked.autoFixEnabled).toBe(false);
    expect(relinked.autoResolveConflictsEnabled).toBe(false);
  });

  it('round-trips the auto-audit toggle and reseeds the defaults after unlink + re-link', () => {
    const p = svc.create({ serverId: 'ws', name: 'P' });
    svc.setGithubLink(p.id, {
      installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main',
      linkedAt: 1700000000000, linkedByUserId: 'user_1',
    });

    svc.setGithubAutoAudit(p.id, false);
    expect(svc.get(p.id)!.github!.autoAuditEnabled).toBe(false);
    svc.setGithubAutoAudit(p.id, true);
    expect(svc.get(p.id)!.github!.autoAuditEnabled).toBe(true);

    // Unlinking clears every automation flag, so linking a repo again is a first
    // link and starts from the defaults rather than the previous repo's choices.
    svc.setGithubAutoFix(p.id, false);
    svc.setGithubAutoResolveConflicts(p.id, false);
    svc.clearGithubLink(p.id);
    svc.setGithubLink(p.id, {
      installationId: 6, repoOwner: 'octo', repoName: 'other', defaultBranch: 'main',
      linkedAt: 1700000000001, linkedByUserId: 'user_1',
    });
    const fresh = svc.get(p.id)!.github!;
    expect(fresh.autoAuditEnabled).toBe(true);
    expect(fresh.autoFixEnabled).toBe(true);
    expect(fresh.autoResolveConflictsEnabled).toBe(true);
  });

  it('enabling auto-fix also enables auto-audit in one atomic write; disabling leaves audit untouched', () => {
    const p = svc.create({ serverId: 'ws', name: 'P' });
    svc.setGithubLink(p.id, {
      installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main',
      linkedAt: 1700000000000, linkedByUserId: 'user_1',
    });
    // Start from an explicitly opted-out project so the implication is exercised
    // rather than masked by the link-time defaults.
    svc.setGithubAutoFix(p.id, false);
    svc.setGithubAutoAudit(p.id, false);

    // Enabling auto-fix must flip BOTH flags so the invariant "auto-fix ⇒
    // auto-audit" can never be observed half-applied.
    expect(svc.get(p.id)!.github!.autoAuditEnabled).toBe(false);
    svc.setGithubAutoFix(p.id, true);
    const both = svc.get(p.id)!.github!;
    expect(both.autoFixEnabled).toBe(true);
    expect(both.autoAuditEnabled).toBe(true);

    // Disabling auto-fix clears only auto-fix; the audit preference is preserved.
    svc.setGithubAutoFix(p.id, false);
    const after = svc.get(p.id)!.github!;
    expect(after.autoFixEnabled).toBe(false);
    expect(after.autoAuditEnabled).toBe(true);
  });

  it('round-trips the auto-merge and auto-sync toggles, and unlink clears them', () => {
    const p = svc.create({ serverId: 'ws', name: 'P' });
    svc.setGithubLink(p.id, {
      installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main',
      linkedAt: 1700000000000, linkedByUserId: 'user_1',
    });
    svc.setGithubAutoMerge(p.id, { enabled: true });
    svc.setGithubAutoSyncBase(p.id, true);
    expect(svc.get(p.id)!.github).toMatchObject({ autoMergeEnabled: true, autoSyncBaseEnabled: true });
    svc.setGithubAutoMerge(p.id, { enabled: false });
    expect(svc.get(p.id)!.github).toMatchObject({ autoMergeEnabled: false, autoSyncBaseEnabled: true });

    svc.setGithubAutoMerge(p.id, { enabled: true });
    svc.clearGithubLink(p.id);
    svc.setGithubLink(p.id, {
      installationId: 6, repoOwner: 'octo', repoName: 'other', defaultBranch: 'main',
      linkedAt: 1700000000001, linkedByUserId: 'user_1',
    });
    expect(svc.get(p.id)!.github).toMatchObject({ autoMergeEnabled: false, autoSyncBaseEnabled: false });
  });

  it('stores whose work auto-merge may merge, independently of the switch, and unlink clears it', () => {
    const p = svc.create({ serverId: 'ws', name: 'P' });
    svc.setGithubLink(p.id, {
      installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main',
      linkedAt: 1700000000000, linkedByUserId: 'user_1',
    });
    svc.setGithubAutoMerge(p.id, { enabled: true, userIds: ['lead', 'cto', 'lead'] });
    expect(svc.get(p.id)!.github).toMatchObject({ autoMergeEnabled: true, autoMergeUserIds: ['lead', 'cto'] });
    // Turning it off keeps the list for next time; changing the list keeps the switch.
    svc.setGithubAutoMerge(p.id, { enabled: false });
    svc.setGithubAutoMerge(p.id, { userIds: ['cto'] });
    expect(svc.get(p.id)!.github).toMatchObject({ autoMergeEnabled: false, autoMergeUserIds: ['cto'] });
    // App users are their own list: setting it leaves the members alone.
    svc.setGithubAutoMerge(p.id, { appUserIds: ['wu-1', 'wu-1', 'wu-2'] });
    expect(svc.get(p.id)!.github).toMatchObject({ autoMergeUserIds: ['cto'], autoMergeAppUserIds: ['wu-1', 'wu-2'] });

    svc.clearGithubLink(p.id);
    svc.setGithubLink(p.id, {
      installationId: 6, repoOwner: 'octo', repoName: 'other', defaultBranch: 'main',
      linkedAt: 1700000000001, linkedByUserId: 'user_1',
    });
    expect(svc.get(p.id)!.github).toMatchObject({ autoMergeUserIds: [], autoMergeAppUserIds: [] });
  });
});
