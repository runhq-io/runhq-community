// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MembersTable } from './MembersTable';

const makeMember = (id: string, name: string, email: string, role: 'owner' | 'member') => ({
  user: { id, email, name, avatarUrl: null },
  role,
});

// owner = Alice, current admin user = Bob (self), plain member = Carol.
const members = [
  makeMember('u1', 'Alice', 'alice@example.com', 'owner'),
  makeMember('u2', 'Bob', 'bob@example.com', 'member'),
  makeMember('u3', 'Carol', 'carol@example.com', 'member'),
];

describe('MembersTable actions "⋯" button', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onRemoveMember: ReturnType<typeof vi.fn>;

  const props = () => ({
    members,
    currentUserId: 'u2',
    isOwnerOrAdmin: true,
    isLocalDev: false,
    currentUser: { id: 'u2', email: 'bob@example.com', name: 'Bob' },
    loading: false,
    onRemoveMember,
    onInviteClick: () => {},
  });

  const rowFor = (name: string) =>
    Array.from(container.querySelectorAll('div[class*="border-b"]')).find((el) =>
      el.textContent?.includes(name),
    ) as HTMLElement | undefined;

  beforeEach(() => {
    onRemoveMember = vi.fn();
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => { root.render(<MembersTable {...props()} />); });
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
  });

  it('shows a visible manage button for a kickable member', () => {
    const btn = container.querySelector('button[aria-label="Manage Carol"]');
    expect(btn).toBeTruthy();
  });

  it('does not show the manage button for the owner or for yourself', () => {
    expect(container.querySelector('button[aria-label="Manage Alice"]')).toBeNull(); // owner
    expect(container.querySelector('button[aria-label="Manage Bob"]')).toBeNull(); // self
  });

  it('opens the menu and kicks the member when chosen', () => {
    const btn = container.querySelector('button[aria-label="Manage Carol"]') as HTMLButtonElement;
    act(() => { btn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

    const kick = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.startsWith('Kick'),
    ) as HTMLButtonElement | undefined;
    expect(kick).toBeTruthy();

    act(() => { kick!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(onRemoveMember).toHaveBeenCalledWith('u3', 'Carol');
  });

  it('does not render a manage button at all when the viewer is not owner/admin', () => {
    act(() => { root.render(<MembersTable {...props()} isOwnerOrAdmin={false} />); });
    expect(container.querySelector('button[aria-label^="Manage "]')).toBeNull();
    // sanity: the row still renders
    expect(rowFor('Carol')).toBeTruthy();
  });
});
