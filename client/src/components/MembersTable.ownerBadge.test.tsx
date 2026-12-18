// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MembersTable } from './MembersTable';

const makeMember = (id: string, name: string, email: string, role: 'owner' | 'member') => ({
  user: { id, email, name, avatarUrl: null },
  role,
});

const baseProps = {
  currentUserId: 'u2',
  isOwnerOrAdmin: false,
  isLocalDev: false,
  currentUser: { id: 'u2', email: 'bob@example.com', name: 'Bob' },
  loading: false,
  onRemoveMember: () => {},
  onInviteClick: () => {},
};

describe('MembersTable owner badge + selectable text', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
  });

  const render = (members: ReturnType<typeof makeMember>[]) => {
    act(() => { root.render(<MembersTable {...baseProps} members={members} />); });
  };

  it('shows an Owner badge on the owner row only', () => {
    render([
      makeMember('u1', 'Alice', 'alice@example.com', 'owner'),
      makeMember('u2', 'Bob', 'bob@example.com', 'member'),
    ]);

    const badges = Array.from(container.querySelectorAll('span')).filter(
      (el) => el.textContent === 'Owner'
    );
    expect(badges.length).toBe(1);

    // The badge lives in the owner's row, next to their name
    const ownerRow = badges[0].closest('div[class*="border-b"]');
    expect(ownerRow?.textContent).toContain('Alice');
    expect(ownerRow?.textContent).not.toContain('Bob');
  });

  it('shows no Owner badge when no member is the owner', () => {
    render([makeMember('u2', 'Bob', 'bob@example.com', 'member')]);
    const badges = Array.from(container.querySelectorAll('span')).filter(
      (el) => el.textContent === 'Owner'
    );
    expect(badges.length).toBe(0);
  });

  it('member rows allow text selection (no select-none) so emails can be copied', () => {
    render([
      makeMember('u1', 'Alice', 'alice@example.com', 'owner'),
      makeMember('u2', 'Bob', 'bob@example.com', 'member'),
    ]);

    const email = Array.from(container.querySelectorAll('p')).find(
      (el) => el.textContent === 'alice@example.com'
    );
    expect(email).toBeTruthy();

    // No ancestor of the email may disable selection
    let node: HTMLElement | null = email!;
    while (node && node !== container) {
      expect(node.className).not.toContain('select-none');
      node = node.parentElement;
    }
  });
});
