// @vitest-environment jsdom
/**
 * Component tests for the workflow-event chat variant (control-room M3).
 *
 * The full `ToolAgentChat` is ~2k lines and depends on many Zustand stores
 * (agentStore, channelStore, connectionStore, …) so mounting it in jsdom
 * requires extensive store-mocking. We therefore exercise the workflow-
 * event rendering primitives in isolation:
 *
 *   - `WorkflowEventLine` — render assertions (DOM attrs, classes, click
 *     dispatch) via @testing-library/react with a real i18next instance.
 *   - `coalesceStepPairs` — pure-function unit tests over fixture arrays.
 *
 * This matches the alternative test-strategy noted in the plan
 *
 * and matches the directory's existing style (sibling-module unit tests
 * over full-component mounts, e.g. todoEmptyState.test.tsx).
 */

import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { i18nResources } from '@runhq/ui';
const enChat = i18nResources.en.chat;
import {
  WorkflowEventLine,
  coalesceStepPairs,
  type WorkflowEventTextMessage,
} from './chat/workflowEventRendering';

// One-shot i18next setup for the whole test module.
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

function makeMessage(
  overrides: Partial<WorkflowEventTextMessage> = {},
): WorkflowEventTextMessage {
  return {
    id: 'msg-1',
    type: 'workflow_event',
    content: '▶ Run started',
    workflowEvent: {
      runId: 'wrun_a',
      nodeId: 't1',
      type: 'workflow.run.started',
      seq: 1,
      occurredAt: 1,
    },
    ...overrides,
  };
}

describe('WorkflowEventLine', () => {
  // Reset DOM between cases so consecutive renders don't collide.
  afterEach(() => cleanup());

  it('renders run.started as a subdued monospace line with workflow data attrs', () => {
    render(
      withI18n(
        <WorkflowEventLine
          message={makeMessage({
            i18nKey: 'workflow_event.run_started',
            i18nParams: {
              triggerKindLabel: { key: 'workflow_event.trigger_kind.cron' },
            },
          })}
          onFocusNode={() => {}}
        />,
      ),
    );

    const el = screen.getByText(/Run started/);
    expect(el).toBeTruthy();
    expect(el.className).toMatch(/font-mono/);
    expect(el.className).toMatch(/text-slate-400/);
    expect(el.getAttribute('data-workflow-event-type')).toBe('workflow.run.started');
    expect(el.getAttribute('data-workflow-event-runid')).toBe('wrun_a');
    expect(el.getAttribute('data-workflow-event-nodeid')).toBe('t1');
  });

  it('localizes triggerKindLabel via the nested key resolver (cron → "Cron schedule")', () => {
    render(
      withI18n(
        <WorkflowEventLine
          message={makeMessage({
            content: 'fallback',
            i18nKey: 'workflow_event.run_started',
            i18nParams: {
              triggerKindLabel: { key: 'workflow_event.trigger_kind.cron' },
            },
          })}
          onFocusNode={() => {}}
        />,
      ),
    );
    expect(screen.getByText(/Cron schedule/)).toBeTruthy();
  });

  it('localizes triggerKindLabel for webhook trigger', () => {
    render(
      withI18n(
        <WorkflowEventLine
          message={makeMessage({
            content: 'fallback',
            i18nKey: 'workflow_event.run_started',
            i18nParams: {
              triggerKindLabel: { key: 'workflow_event.trigger_kind.webhook' },
            },
          })}
          onFocusNode={() => {}}
        />,
      ),
    );
    expect(screen.getByText(/Webhook/)).toBeTruthy();
  });

  it('falls back to message.content when no i18nKey is set', () => {
    render(
      withI18n(
        <WorkflowEventLine
          message={makeMessage({ content: 'literal server-rendered fallback' })}
          onFocusNode={() => {}}
        />,
      ),
    );
    expect(screen.getByText('literal server-rendered fallback')).toBeTruthy();
  });

  it('emits workflow:focus-node CustomEvent on click when nodeId is present', () => {
    const events: Array<{ nodeId: string; runId: string }> = [];
    const listener = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener('workflow:focus-node', listener);

    try {
      render(
        withI18n(
          <WorkflowEventLine
            message={makeMessage({
              i18nKey: 'workflow_event.step_started',
              i18nParams: { nodeLabel: 'http' },
              workflowEvent: {
                runId: 'wrun_a',
                nodeId: 'h1',
                type: 'workflow.step.started',
                seq: 2,
                occurredAt: 1,
              },
            })}
            onFocusNode={(nodeId, runId) => {
              window.dispatchEvent(
                new CustomEvent('workflow:focus-node', { detail: { nodeId, runId } }),
              );
            }}
          />,
        ),
      );

      fireEvent.click(screen.getByText(/http/));
      expect(events).toEqual([{ nodeId: 'h1', runId: 'wrun_a' }]);
    } finally {
      window.removeEventListener('workflow:focus-node', listener);
    }
  });

  it('does not invoke onFocusNode when nodeId is null (run-level event)', () => {
    let calls = 0;
    render(
      withI18n(
        <WorkflowEventLine
          message={makeMessage({
            content: '■ Run cancelled',
            i18nKey: 'workflow_event.run_finished_cancelled',
            i18nParams: {},
            workflowEvent: {
              runId: 'wrun_a',
              nodeId: null,
              type: 'workflow.run.finished',
              seq: 7,
              occurredAt: 1,
            },
          })}
          onFocusNode={() => { calls += 1; }}
        />,
      ),
    );

    // Click the row; with no nodeId the row is non-interactive so onFocusNode
    // should never fire.
    fireEvent.click(screen.getByText(/Run cancelled/));
    expect(calls).toBe(0);
  });

  it('marks the row as a button (role + tabIndex) only when nodeId is present', () => {
    const { unmount } = render(
      withI18n(
        <WorkflowEventLine
          message={makeMessage()}
          onFocusNode={() => {}}
        />,
      ),
    );
    const clickableEl = screen.getByText(/Run started/);
    expect(clickableEl.getAttribute('role')).toBe('button');
    expect(clickableEl.getAttribute('tabindex')).toBe('0');
    unmount();

    render(
      withI18n(
        <WorkflowEventLine
          message={makeMessage({
            content: '■ Run cancelled',
            workflowEvent: {
              runId: 'wrun_a', nodeId: null, type: 'workflow.run.finished',
              seq: 7, occurredAt: 1,
            },
          })}
          onFocusNode={() => {}}
        />,
      ),
    );
    const inertEl = screen.getByText(/Run cancelled/);
    expect(inertEl.getAttribute('role')).toBeNull();
    expect(inertEl.getAttribute('tabindex')).toBeNull();
  });
});

describe('coalesceStepPairs', () => {
  it('coalesces sub-100ms (step.started, step.finished) pairs for the same node', () => {
    const base: WorkflowEventTextMessage[] = [
      {
        id: 'a', type: 'workflow_event', content: '→ http started',
        i18nKey: 'workflow_event.step_started',
        i18nParams: { nodeLabel: 'http' },
        workflowEvent: { runId: 'r1', nodeId: 'h1', type: 'workflow.step.started', seq: 1, occurredAt: 1 },
      },
      {
        id: 'b', type: 'workflow_event', content: '✓ http finished in 42ms',
        i18nKey: 'workflow_event.step_finished',
        i18nParams: { nodeLabel: 'http', durationMs: 42 },
        workflowEvent: { runId: 'r1', nodeId: 'h1', type: 'workflow.step.finished', seq: 2, occurredAt: 2 },
      },
    ];

    const out = coalesceStepPairs(base);
    expect(out).toHaveLength(1);
    expect(out[0].i18nKey).toBe('workflow_event.step_finished_coalesced');
    expect(out[0].i18nParams).toEqual({ nodeLabel: 'http', durationMs: 42 });
    // It keeps the finished event's identity (so click → finished node).
    expect(out[0].workflowEvent?.type).toBe('workflow.step.finished');
  });

  it('does NOT coalesce when durationMs >= 100', () => {
    const base: WorkflowEventTextMessage[] = [
      {
        id: 'a', type: 'workflow_event', content: '→ http started',
        i18nKey: 'workflow_event.step_started',
        i18nParams: { nodeLabel: 'http' },
        workflowEvent: { runId: 'r1', nodeId: 'h1', type: 'workflow.step.started', seq: 1, occurredAt: 1 },
      },
      {
        id: 'b', type: 'workflow_event', content: '✓ http finished in 250ms',
        i18nKey: 'workflow_event.step_finished',
        i18nParams: { nodeLabel: 'http', durationMs: 250 },
        workflowEvent: { runId: 'r1', nodeId: 'h1', type: 'workflow.step.finished', seq: 2, occurredAt: 2 },
      },
    ];

    expect(coalesceStepPairs(base)).toHaveLength(2);
  });

  it('does NOT coalesce when nodeId differs', () => {
    const base: WorkflowEventTextMessage[] = [
      {
        id: 'a', type: 'workflow_event', content: '→ http started',
        i18nKey: 'workflow_event.step_started',
        i18nParams: { nodeLabel: 'http' },
        workflowEvent: { runId: 'r1', nodeId: 'h1', type: 'workflow.step.started', seq: 1, occurredAt: 1 },
      },
      {
        id: 'b', type: 'workflow_event', content: '✓ agent finished in 42ms',
        i18nKey: 'workflow_event.step_finished',
        i18nParams: { nodeLabel: 'agent', durationMs: 42 },
        workflowEvent: { runId: 'r1', nodeId: 'a1', type: 'workflow.step.finished', seq: 2, occurredAt: 2 },
      },
    ];

    expect(coalesceStepPairs(base)).toHaveLength(2);
  });

  it('does NOT coalesce when runId differs', () => {
    const base: WorkflowEventTextMessage[] = [
      {
        id: 'a', type: 'workflow_event', content: '→ http started',
        i18nKey: 'workflow_event.step_started',
        i18nParams: { nodeLabel: 'http' },
        workflowEvent: { runId: 'r1', nodeId: 'h1', type: 'workflow.step.started', seq: 1, occurredAt: 1 },
      },
      {
        id: 'b', type: 'workflow_event', content: '✓ http finished in 42ms',
        i18nKey: 'workflow_event.step_finished',
        i18nParams: { nodeLabel: 'http', durationMs: 42 },
        workflowEvent: { runId: 'r2', nodeId: 'h1', type: 'workflow.step.finished', seq: 2, occurredAt: 2 },
      },
    ];

    expect(coalesceStepPairs(base)).toHaveLength(2);
  });

  it('passes non-workflow-event rows through unchanged', () => {
    const base: WorkflowEventTextMessage[] = [
      { id: 'u', type: 'user', content: 'hello' },
      { id: 'a', type: 'agent', content: 'hi back' },
    ];
    expect(coalesceStepPairs(base)).toEqual(base);
  });
});

