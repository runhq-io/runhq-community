// @vitest-environment jsdom
/**
 * Component tests for ActiveGoalBanner (M8 D20).
 *
 * Strategy mirrors `ToolAgentChat.operator.test.tsx`: we exercise the
 * component in isolation with a hand-driven Zustand store mutation rather
 * than mounting the full chat surface (which depends on many stores +
 * window.server). The store is mutated directly via `setState` between
 * renders to verify the reactive subscription.
 */

import React from 'react';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { i18nResources } from '@runhq/ui';
const enChat = i18nResources.en.chat;
import { ActiveGoalBanner } from './ActiveGoalBanner';
import { useOperatorChannelStore, type ActiveGoal } from '@runhq/ui';
import { useAuthStore } from '@runhq/ui';

beforeAll(async () => {
  if (!i18next.isInitialized) {
    await i18next.use(initReactI18next).init({
      lng: 'en',
      fallbackLng: 'en',
      resources: { en: { chat: enChat } },
      interpolation: { escapeValue: false },
    });
  }
});

function withI18n(node: React.ReactNode) {
  return <I18nextProvider i18n={i18next}>{node}</I18nextProvider>;
}

function makeGoal(overrides: Partial<ActiveGoal> = {}): ActiveGoal {
  return {
    id: 'goal_1',
    channelId: 'ch_1',
    goal: 'Refactor slack alerts',
    status: 'in_progress',
    setByActorKind: 'user',
    setByActorId: 'user_1',
    startedAt: 1700000000000,
    lastUpdatedAt: 1700000000000,
    ...overrides,
  };
}

function resetStores() {
  // Fresh slate for each test — Zustand stores are module-singletons.
  useOperatorChannelStore.setState({ activeGoals: {} });
  // Default to logged-out so attribution falls back to "Set by Operator"
  // unless a test sets a user explicitly.
  useAuthStore.setState({ user: null });
  // Stub fetch so the hydration effect doesn't error in jsdom.
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ activeGoal: null }),
    }),
  );
  // Also stub server.connection so buildUrl/getHeaders short-circuits.
  (window as unknown as { server?: unknown }).server = {
    connection: {
      buildUrl: (p: string) => p,
      getHeaders: () => ({}),
    },
  };
}

describe('ActiveGoalBanner', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders nothing when no goal is set for the channel', () => {
    resetStores();
    // No entry for ch_1 → goal === undefined → render-nothing branch.
    const { container } = render(withI18n(<ActiveGoalBanner channelId="ch_1" />));
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId('active-goal-banner')).toBeNull();
  });

  it('renders nothing when the slot is explicitly null (no goal)', () => {
    resetStores();
    act(() => {
      useOperatorChannelStore.setState({ activeGoals: { ch_1: null } });
    });
    render(withI18n(<ActiveGoalBanner channelId="ch_1" />));
    expect(screen.queryByTestId('active-goal-banner')).toBeNull();
  });

  it('renders goal text + status pill + actor attribution when present', () => {
    resetStores();
    useAuthStore.setState({
      user: {
        id: 'user_1',
        email: 'a@b.c',
        name: 'A',
      },
    });
    act(() => {
      useOperatorChannelStore.setState({
        activeGoals: { ch_1: makeGoal({ goal: 'Refactor slack alerts' }) },
      });
    });
    render(withI18n(<ActiveGoalBanner channelId="ch_1" />));
    expect(screen.getByTestId('active-goal-banner')).toBeTruthy();
    expect(screen.getByTestId('active-goal-text').textContent).toBe(
      'Refactor slack alerts',
    );
    expect(screen.getByTestId('active-goal-status').textContent).toBe('In progress');
    // setByActorId === current user id → "Set by you"
    expect(screen.getByTestId('active-goal-attribution').textContent).toBe('Set by you');
  });

  it('renders "Set by Operator" attribution when actor kind is operator', () => {
    resetStores();
    useAuthStore.setState({
      user: { id: 'user_1', email: 'a@b.c', name: 'A' },
    });
    act(() => {
      useOperatorChannelStore.setState({
        activeGoals: {
          ch_1: makeGoal({ setByActorKind: 'operator', setByActorId: 'op_1' }),
        },
      });
    });
    render(withI18n(<ActiveGoalBanner channelId="ch_1" />));
    expect(screen.getByTestId('active-goal-attribution').textContent).toBe(
      'Set by Operator',
    );
  });

  it('renders status pill text matching the goal status (paused / done)', () => {
    resetStores();
    act(() => {
      useOperatorChannelStore.setState({
        activeGoals: { ch_1: makeGoal({ status: 'paused' }) },
      });
    });
    const { rerender } = render(withI18n(<ActiveGoalBanner channelId="ch_1" />));
    expect(screen.getByTestId('active-goal-status').textContent).toBe('Paused');

    act(() => {
      useOperatorChannelStore.setState({
        activeGoals: { ch_1: makeGoal({ status: 'done' }) },
      });
    });
    rerender(withI18n(<ActiveGoalBanner channelId="ch_1" />));
    expect(screen.getByTestId('active-goal-status').textContent).toBe('Done');
  });

  it('re-renders when the store updates (set → clear)', () => {
    resetStores();
    act(() => {
      useOperatorChannelStore.setState({
        activeGoals: { ch_1: makeGoal({ goal: 'V1 goal' }) },
      });
    });
    render(withI18n(<ActiveGoalBanner channelId="ch_1" />));
    expect(screen.getByTestId('active-goal-text').textContent).toBe('V1 goal');

    // Mutate the slot — banner should re-render with the new body.
    act(() => {
      useOperatorChannelStore.getState().applyActiveGoalEvent(
        'ch_1',
        makeGoal({ goal: 'V2 goal' }),
      );
    });
    expect(screen.getByTestId('active-goal-text').textContent).toBe('V2 goal');

    // Now clear the slot — banner should unmount its content.
    act(() => {
      useOperatorChannelStore.getState().applyActiveGoalEvent('ch_1', null);
    });
    expect(screen.queryByTestId('active-goal-banner')).toBeNull();
  });

  it('omits the Clear button when onSendChatMessage is not provided', () => {
    resetStores();
    act(() => {
      useOperatorChannelStore.setState({
        activeGoals: { ch_1: makeGoal() },
      });
    });
    render(withI18n(<ActiveGoalBanner channelId="ch_1" />));
    expect(screen.queryByTestId('active-goal-clear')).toBeNull();
  });

  it('sends the templated clear message when Clear is confirmed', async () => {
    resetStores();
    act(() => {
      useOperatorChannelStore.setState({
        activeGoals: { ch_1: makeGoal() },
      });
    });
    const onSend = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('confirm', vi.fn().mockReturnValue(true));
    render(
      withI18n(
        <ActiveGoalBanner channelId="ch_1" onSendChatMessage={onSend} />,
      ),
    );
    fireEvent.click(screen.getByTestId('active-goal-clear'));
    // The handler is async; await a microtask flush.
    await Promise.resolve();
    expect(onSend).toHaveBeenCalledWith('clear the active goal');
  });

  it('does not send when the user cancels the confirm dialog', async () => {
    resetStores();
    act(() => {
      useOperatorChannelStore.setState({
        activeGoals: { ch_1: makeGoal() },
      });
    });
    const onSend = vi.fn();
    vi.stubGlobal('confirm', vi.fn().mockReturnValue(false));
    render(
      withI18n(
        <ActiveGoalBanner channelId="ch_1" onSendChatMessage={onSend} />,
      ),
    );
    fireEvent.click(screen.getByTestId('active-goal-clear'));
    await Promise.resolve();
    expect(onSend).not.toHaveBeenCalled();
  });
});
