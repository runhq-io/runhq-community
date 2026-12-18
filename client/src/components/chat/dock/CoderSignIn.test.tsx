// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { AssistantAgentOption } from '@runhq/server-protocol';

const canSignIn = vi.hoisted(() => ({ value: true }));
vi.mock('@runhq/ui', () => ({ useHasPermission: () => canSignIn.value }));
vi.mock('../../ClaudeLoginPanel', () => ({ ClaudeLoginPanel: () => null }));
vi.mock('../../CodexLoginPanel', () => ({ CodexLoginPanel: () => null }));

import { CoderSignIn } from './CoderSignIn';

const option = (over: Partial<AssistantAgentOption>): AssistantAgentOption => ({
  id: 'a', name: 'Claude Coder', character: null, engine: 'claude', model: null, available: true, isDefault: true, ...over,
});

afterEach(() => { cleanup(); canSignIn.value = true; });

describe('CoderSignIn', () => {
  it('offers the sign-in of the coder that is logged out', () => {
    render(<CoderSignIn agent={option({ available: false })} onSignedIn={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Sign in to Claude' })).toBeTruthy();
  });

  it('shows nothing when signed in, on the API, before the list answers, or without permission', () => {
    const { container, rerender } = render(<CoderSignIn agent={option({})} onSignedIn={vi.fn()} />);
    expect(container.innerHTML).toBe('');
    rerender(<CoderSignIn agent={option({ engine: 'api', available: false })} onSignedIn={vi.fn()} />);
    expect(container.innerHTML).toBe('');
    rerender(<CoderSignIn agent={null} onSignedIn={vi.fn()} />);
    expect(container.innerHTML).toBe('');
    canSignIn.value = false;
    rerender(<CoderSignIn agent={option({ available: false })} onSignedIn={vi.fn()} />);
    expect(container.innerHTML).toBe('');
  });
});
