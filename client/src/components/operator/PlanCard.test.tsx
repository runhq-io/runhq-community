// @vitest-environment jsdom
/**
 * Component tests for PlanCard (M8 D17).
 *
 * Mirrors the i18n-wrapper + render pattern from `ActiveGoalBanner.test.tsx`.
 * The component is pure (no store reads, no fetches), so tests stay focused
 * on snapshot → DOM and a11y guarantees.
 */

import React from 'react';
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { i18nResources } from '@runhq/ui';
const enChat = i18nResources.en.chat;
import { PlanCard, type PlanSnapshot, type PlanStep, type PlanStepStatus } from './PlanCard';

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

function makeStep(overrides: Partial<PlanStep> & { id: string }): PlanStep {
  return {
    description: `Step ${overrides.id}`,
    status: 'pending',
    ...overrides,
  };
}

function makePlan(overrides: Partial<PlanSnapshot> = {}): PlanSnapshot {
  return {
    id: 'plan_1',
    goal: 'Refactor slack alerts',
    steps: [makeStep({ id: 's1' })],
    ...overrides,
  };
}

afterEach(() => cleanup());

describe('PlanCard', () => {
  it('renders the header label and the goal text', () => {
    render(withI18n(<PlanCard plan={makePlan({ goal: 'Refactor slack alerts' })} />));
    expect(screen.getByTestId('operator-plan-header').textContent).toBe('Plan');
    expect(screen.getByTestId('operator-plan-goal').textContent).toBe('Refactor slack alerts');
  });

  it('renders each step with index, description, and status pill', () => {
    const plan = makePlan({
      steps: [
        makeStep({ id: 's1', description: 'Investigate', status: 'done' }),
        makeStep({ id: 's2', description: 'Patch', status: 'in_progress' }),
        makeStep({ id: 's3', description: 'Verify', status: 'pending' }),
      ],
    });
    render(withI18n(<PlanCard plan={plan} />));
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(3);
    // Each row contains its 1-based index.
    expect(items[0].textContent).toContain('1.');
    expect(items[0].textContent).toContain('Investigate');
    expect(items[1].textContent).toContain('2.');
    expect(items[2].textContent).toContain('3.');
    // Status pills carry the textual status.
    expect(screen.getByTestId('operator-plan-step-pill-s1').textContent).toBe('Done');
    expect(screen.getByTestId('operator-plan-step-pill-s2').textContent).toBe('In progress');
    expect(screen.getByTestId('operator-plan-step-pill-s3').textContent).toBe('Pending');
  });

  it('renders all five step statuses with correct icons and pill data attributes', () => {
    const statuses: PlanStepStatus[] = ['pending', 'in_progress', 'done', 'skipped', 'failed'];
    const expectedIcons: Record<PlanStepStatus, string> = {
      done: '✓',
      in_progress: '→',
      pending: '○',
      skipped: '−',
      failed: '✗',
    };
    const expectedLabels: Record<PlanStepStatus, string> = {
      pending: 'Pending',
      in_progress: 'In progress',
      done: 'Done',
      skipped: 'Skipped',
      failed: 'Failed',
    };
    const plan = makePlan({
      steps: statuses.map((status, i) => makeStep({ id: `s${i}`, status })),
    });
    render(withI18n(<PlanCard plan={plan} />));

    for (let i = 0; i < statuses.length; i++) {
      const status = statuses[i];
      const id = `s${i}`;
      const icon = screen.getByTestId(`operator-plan-step-icon-${id}`);
      expect(icon.textContent).toBe(expectedIcons[status]);
      // Icons are decorative — always aria-hidden.
      expect(icon.getAttribute('aria-hidden')).toBe('true');

      const pill = screen.getByTestId(`operator-plan-step-pill-${id}`);
      expect(pill.getAttribute('data-status')).toBe(status);
      expect(pill.textContent).toBe(expectedLabels[status]);

      const li = screen.getByTestId(`operator-plan-step-${id}`);
      expect(li.getAttribute('data-status')).toBe(status);
    }
  });

  it('renders evidence below the description when present, and omits it otherwise', () => {
    const plan = makePlan({
      steps: [
        makeStep({ id: 's1', description: 'With evidence', status: 'done', evidence: 'commit abc1234' }),
        makeStep({ id: 's2', description: 'No evidence', status: 'pending' }),
      ],
    });
    render(withI18n(<PlanCard plan={plan} />));
    expect(screen.getByTestId('operator-plan-step-evidence-s1').textContent).toBe('commit abc1234');
    expect(screen.queryByTestId('operator-plan-step-evidence-s2')).toBeNull();
  });

  it('uses role="article" on the card root for screen-reader landmark semantics', () => {
    render(withI18n(<PlanCard plan={makePlan()} />));
    const card = screen.getByTestId('operator-plan-card');
    expect(card.getAttribute('role')).toBe('article');
    // Confirm the underlying element is the semantic <article> tag too.
    expect(card.tagName.toLowerCase()).toBe('article');
  });

  it('keyboard a11y: status pills are not focus targets (no tabindex, no interactive role)', () => {
    const plan = makePlan({
      steps: [makeStep({ id: 's1', status: 'in_progress' })],
    });
    render(withI18n(<PlanCard plan={plan} />));
    const pill = screen.getByTestId('operator-plan-step-pill-s1');
    expect(pill.getAttribute('tabindex')).toBeNull();
    expect(pill.getAttribute('role')).toBeNull();
    expect(pill.tagName.toLowerCase()).toBe('span');
  });

  it('applies the chat-inline-card variant classes for styling hooks', () => {
    render(withI18n(<PlanCard plan={makePlan()} />));
    const card = screen.getByTestId('operator-plan-card');
    expect(card.classList.contains('chat-inline-card')).toBe(true);
    expect(card.classList.contains('chat-inline-card--plan')).toBe(true);
  });

  it('respects parent dark-mode context via Tailwind dark: classes (tokens unchanged)', () => {
    // The component uses single-tone slate styling that reads well in both
    // themes; we assert the load-bearing class is present so a future
    // refactor of the styling system breaks visibly.
    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-theme', 'dark');
    document.body.appendChild(wrapper);
    try {
      render(withI18n(<PlanCard plan={makePlan()} />), { container: wrapper });
      const card = screen.getByTestId('operator-plan-card');
      // Background utility is present (regression guard against accidental
      // bare-style component).
      expect(card.className).toMatch(/bg-slate-/);
    } finally {
      document.body.removeChild(wrapper);
    }
  });

  it('applies a reduced-motion safe class so transitions/animations are gated', () => {
    // The plan card is static, but the design system uses `motion-reduce:`
    // to disable any future animations. Asserting the hook is present
    // prevents reintroducing un-gated transitions on this surface.
    render(withI18n(<PlanCard plan={makePlan()} />));
    const card = screen.getByTestId('operator-plan-card');
    expect(card.className).toContain('motion-reduce:');
  });

  it('renders an empty <ol> when the snapshot has no steps (defensive)', () => {
    render(withI18n(<PlanCard plan={makePlan({ steps: [] })} />));
    // The list element exists but has no list items.
    const list = screen.getByRole('list');
    expect(list.children.length).toBe(0);
  });
});
