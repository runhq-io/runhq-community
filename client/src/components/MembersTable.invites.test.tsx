// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useRoleStore } from '@runhq/ui';
import { MembersTable } from './MembersTable';

const makeMember = (id: string, name: string, email: string, role: 'owner' | 'member') => ({
  user: { id, email, name, avatarUrl: null },
  role,
});

const role = (id: string, name: string, isEveryone = false) => ({
  id, serverId: 'ws_1', name, color: '#22c55e', position: 1, permissions: {}, isEveryone,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
});

const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe('MembersTable invited people', () => {
  let container: HTMLDivElement;
  let root: Root;
  let grants: { email: string; roleId: string }[];
  let invites: { email: string; role: string; expiresAt: string; createdAt: string }[];
  let roles: Record<string, ReturnType<typeof vi.fn>>;
  let cloud: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(async () => {
    grants = [{ email: 'new@example.com', roleId: 'role_admin' }];
    invites = [
      { email: 'new@example.com', role: 'member', expiresAt: inDays(6.5), createdAt: inDays(-1) },
      { email: 'late@example.com', role: 'member', expiresAt: inDays(-1), createdAt: inDays(-8) },
      // Carol joined through an invite link; her email invite went unused.
      { email: 'carol@example.com', role: 'member', expiresAt: inDays(3), createdAt: inDays(-1) },
    ];
    roles = {
      listPendingGrants: vi.fn(async () => grants),
      grantPending: vi.fn(async (roleId: string, email: string) => { grants.push({ email, roleId }); return true; }),
      revokePending: vi.fn(async (roleId: string, email: string) => {
        grants = grants.filter((g) => !(g.email === email && g.roleId === roleId));
        return true;
      }),
      clearPending: vi.fn(async (email: string) => { grants = grants.filter((g) => g.email !== email); return true; }),
      assignUser: vi.fn(async () => true),
      unassignUser: vi.fn(async () => true),
      list: vi.fn(async () => ({ roles: useRoleStore.getState().roles, userRoles: [] })),
    };
    cloud = {
      getSentInvites: vi.fn(async () => ({ success: true, invites })),
      cancelInvite: vi.fn(async () => ({ success: true })),
    };
    (window as any).server = { roles, cloud };
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    useRoleStore.setState({
      roles: [role('role_everyone', '@everyone', true), role('role_admin', 'admin'), role('role_qa', 'QA')] as any,
      userRoleMap: new Map(),
      pendingGrants: null,
    });

    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <MembersTable
          members={[
            makeMember('u1', 'Alice', 'alice@example.com', 'owner'),
            makeMember('u3', 'Carol', 'carol@example.com', 'member'),
          ]}
          currentUserId="u1"
          isOwnerOrAdmin
          isLocalDev={false}
          currentUser={{ id: 'u1', email: 'alice@example.com', name: 'Alice' }}
          loading={false}
          onRemoveMember={() => {}}
          onInviteClick={() => {}}
          serverId="ws_1"
        />,
      );
    });
    await flush();
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
    delete (window as any).server;
    vi.restoreAllMocks();
  });

  const inviteRow = (email: string) =>
    container.querySelector(`button[aria-label="Manage invite for ${email}"]`)?.closest<HTMLElement>('div[class*="border-b"]') ?? null;

  const openRoles = async (email: string) => {
    const btn = container.querySelector(`button[aria-label="Manage invite for ${email}"]`) as HTMLButtonElement;
    act(() => { btn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const rolesItem = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Roles')!;
    act(() => { rolesItem.parentElement!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
  };

  it('lists open invites with their status and the roles waiting for them', () => {
    expect(container.textContent).toContain('Invited');
    const fresh = inviteRow('new@example.com')!;
    expect(fresh.textContent).toContain('Invited · expires in 6 days');
    expect(fresh.textContent).toContain('admin');
    expect(inviteRow('late@example.com')!.textContent).toContain('Invite expired');
  });

  it('does not list an invite for someone who is already a member', () => {
    expect(inviteRow('carol@example.com')).toBeNull();
  });

  it('gives an invited email a role before they have an account', async () => {
    await openRoles('late@example.com');
    const qa = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'QA')!;
    await act(async () => { qa.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();

    expect(roles.grantPending).toHaveBeenCalledWith('role_qa', 'late@example.com');
    expect(inviteRow('late@example.com')!.textContent).toContain('QA');
  });

  it('takes a waiting role back off an invite', async () => {
    await openRoles('new@example.com');
    const admin = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'admin')!;
    await act(async () => { admin.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();

    expect(roles.revokePending).toHaveBeenCalledWith('role_admin', 'new@example.com');
    expect(inviteRow('new@example.com')!.textContent).not.toContain('admin');
  });

  it('cancelling an invite drops it and the roles waiting on it', async () => {
    const btn = container.querySelector('button[aria-label="Manage invite for new@example.com"]') as HTMLButtonElement;
    act(() => { btn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const cancel = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Cancel invite')!;
    await act(async () => { cancel.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();

    expect(cloud.cancelInvite).toHaveBeenCalledWith('ws_1', 'new@example.com');
    expect(roles.clearPending).toHaveBeenCalledWith('new@example.com');
    expect(inviteRow('new@example.com')).toBeNull();
  });
});
