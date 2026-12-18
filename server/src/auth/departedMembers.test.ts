/**
 * A member removed from the workspace keeps a valid session token (they are verified offline, up to 24 hours). When
 * the member directory drops them, this server must refuse those tokens and close their open sockets — the same
 * mechanism a "sign out of all devices" uses — and keep doing so across a restart.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalAccessPolicy } from './localAccessPolicy.js';
import { NetworkSessionRegistry } from './networkSessions.js';
import { DepartedMemberSessions } from './departedMembers.js';

const NOW = 1_800_000_000_000;
let dir: string;
let now: number;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'departed-'));
  now = NOW;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const policyStore = () => new LocalAccessPolicy({ filePath: path.join(dir, 'access-policy.json'), now: () => now });
const departed = (policy: LocalAccessPolicy) => new DepartedMemberSessions({ filePath: path.join(dir, 'member-directory.json'), policy, now: () => now });

describe('a member removed from the workspace', () => {
  it('loses every session issued before, and its open sockets, the moment the directory drops them', async () => {
    const policy = policyStore();
    const sessions = new NetworkSessionRegistry(policy);
    sessions.start();
    const revoker = departed(policy);
    const daveSocket = vi.fn();
    sessions.register({ network: { clientIp: null, internal: true }, credential: () => ({ userId: 'dave', issuedAtMs: NOW - 60_000 }), refuse: vi.fn(), signedOut: daveSocket });
    const aliceSocket = vi.fn();
    sessions.register({ network: { clientIp: null, internal: true }, credential: () => ({ userId: 'alice', issuedAtMs: NOW - 60_000 }), refuse: vi.fn(), signedOut: aliceSocket });

    revoker.onDirectory(new Set(['alice', 'dave']));
    expect(policy.signedOut({ userId: 'dave', issuedAtMs: NOW - 60_000 })).toBe(false);
    now += 5 * 60_000;
    revoker.onDirectory(new Set(['alice']));
    expect(policy.signedOut({ userId: 'dave', issuedAtMs: NOW - 60_000 })).toBe(true);
    expect(policy.signedOut({ userId: 'dave' })).toBe(true);
    expect(policy.signedOut({ userId: 'alice', issuedAtMs: NOW - 60_000 })).toBe(false);
    expect(daveSocket).toHaveBeenCalledTimes(1);
    expect(aliceSocket).not.toHaveBeenCalled();
    // Invited back later: a session issued after that is theirs again.
    now += 60_000;
    expect(policy.signedOut({ userId: 'dave', issuedAtMs: now })).toBe(false);
    sessions.stop();
  });

  it('stays signed out across a restart, and is noticed even when they left while the server was down', () => {
    const before = policyStore();
    departed(before).onDirectory(new Set(['alice', 'dave', 'erin']));
    now += 60_000;
    departed(before).onDirectory(new Set(['alice', 'erin']));
    // Restart: a fresh store and revoker read what was persisted.
    const after = policyStore();
    after.load();
    expect(after.signedOut({ userId: 'dave', issuedAtMs: NOW })).toBe(true);
    now += 60_000;
    departed(after).onDirectory(new Set(['alice']));
    expect(after.signedOut({ userId: 'erin', issuedAtMs: NOW })).toBe(true);
  });
});
