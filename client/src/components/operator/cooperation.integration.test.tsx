// @vitest-environment jsdom
/**
 * Operator cooperation E2E substitute (M8 D15 — Task 23).
 *
 * The M8 plan calls for a Playwright E2E covering the
 * "Ambiguous Turn → ask_user → Resumed Turn" flow at
 * `client/playwright/operator-ambiguous-turn.e2e.ts`. Playwright is not
 * currently set up in this project (no `client/playwright/` directory,
 * no `playwright` dependency in `client/package.json`), so adding the
 * full end-to-end harness — deps, config, CI plumbing, fixture
 * patterns — would be a multi-day infrastructure project outside M8's
 * scope.
 *
 * Per the plan's deferred-infrastructure note, this file substitutes a
 * React Testing Library + jsdom integration test exercising the same
 * flow at the highest fidelity our existing client test infrastructure
 * supports:
 *
 *   1. Render `QuestionCard` in `pending` state (the chat-message
 *      variant the user actually sees when the agent suspends a turn
 *      on `ask_user`).
 *   2. User sees the card (`role="article"`), question text, and the
 *      structured radio options.
 *   3. User picks a radio, clicks Submit.
 *   4. The component POSTs to `/api/operator/questions/:id/answer`
 *      with the chosen answer — we intercept via a stubbed `fetch`.
 *   5. Server returns 200 → the WS push that carries the updated
 *      `questionSnapshot` is simulated by re-rendering the component
 *      with `status: 'answered'`.
 *   6. The card re-renders in `answered` state, showing the chosen
 *      answer and the "Answered by …" attribution; the Submit button
 *      is gone.
 *
 * Unlike the per-state component tests in `QuestionCard.test.tsx`,
 * this exercises the round-trip (pending → POST → answered re-render)
 * as a single user flow, with `rerender` simulating the WS-driven
 * snapshot replacement.
 */

import React from 'react';
import {
  describe,
  it,
  expect,
  beforeAll,
  afterEach,
  vi,
  type Mock,
} from 'vitest';
import {
  render,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { i18nResources } from '@runhq/ui';
const enChat = i18nResources.en.chat;
import { QuestionCard, type QuestionSnapshot } from './QuestionCard';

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

/**
 * Snapshot the server happy-path: a real-looking 200 with the row's
 * post-answer shape. The component does not consume the body on
 * success — the next WS-pushed snapshot is the source of truth — but
 * the realistic payload keeps this test honest if that ever changes.
 */
function setupFetch(): Mock {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : (input as Request).url ?? String(input);
    if (
      url.endsWith('/api/operator/questions/qu_x/answer') &&
      init?.method === 'POST'
    ) {
      const body = JSON.parse(init.body as string) as { answer: string | string[] };
      return new Response(
        JSON.stringify({
          ok: true,
          question: {
            id: 'qu_x',
            status: 'answered',
            answer: body.answer,
            answeredBy: 'user_1',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unmocked fetch: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  // Mirror `setupFetchAndConnection` from QuestionCard.test.tsx — the
  // component reads buildUrl/getHeaders off `window.server.connection`.
  (window as unknown as { server?: unknown }).server = {
    connection: {
      buildUrl: (p: string) => p,
      getHeaders: () => ({}),
    },
  };
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as { server?: unknown }).server;
});

describe('Operator cooperation E2E — ambiguous turn → ask_user → resumed (Playwright substitute)', () => {
  it('renders the pending card with question + options; submitting POSTs the chosen answer; the answered re-render shows the answer and removes the form', async () => {
    const fetchMock = setupFetch();

    const pending: QuestionSnapshot = {
      id: 'qu_x',
      question: 'Which Slack channel?',
      options: ['#alerts', '#alerts-staging'],
      multiselect: false,
      status: 'pending',
    };

    const { rerender } = render(withI18n(<QuestionCard question={pending} />));

    // ----- 1. Pending card is visible with question + radio options. -----
    const card = screen.getByRole('article');
    expect(card).toBeTruthy();
    expect(card.getAttribute('data-status')).toBe('pending');

    expect(screen.getByTestId('operator-question-text').textContent).toBe(
      'Which Slack channel?',
    );

    // Structured options route through the QuestionCard radio fieldset.
    // The visible labels include the "#" prefix, so the radio inputs are
    // found by testid + verified by label text on the parent <label>.
    const opt0 = screen.getByTestId('operator-question-option-0') as HTMLInputElement;
    const opt1 = screen.getByTestId('operator-question-option-1') as HTMLInputElement;
    expect(opt0.getAttribute('type')).toBe('radio');
    expect(opt1.getAttribute('type')).toBe('radio');
    expect(opt0.value).toBe('#alerts');
    expect(opt1.value).toBe('#alerts-staging');

    const submit = screen.getByTestId('operator-question-submit');
    expect(submit.textContent).toBe('Submit');

    // ----- 2. User picks an option and submits. -----
    fireEvent.click(opt0);
    fireEvent.click(submit);

    // ----- 3. The component POSTs the answer with the right body. -----
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/operator/questions/qu_x/answer');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ answer: '#alerts' });

    // No client-side state mutation on success — the card stays
    // `pending` until the WS push delivers an `answered` snapshot.
    // That is the QuestionCard contract; the next step simulates the
    // push by rerendering with the updated snapshot.
    expect(screen.getByTestId('operator-question-card').getAttribute('data-status'))
      .toBe('pending');

    // ----- 4. Simulate the WS-driven snapshot replacement. -----
    const answered: QuestionSnapshot = {
      ...pending,
      status: 'answered',
      answer: '#alerts',
      answeredBy: 'user_1',
    };
    rerender(withI18n(<QuestionCard question={answered} />));

    // ----- 5. Card re-renders read-only with the chosen answer + attribution. -----
    const answeredCard = screen.getByTestId('operator-question-card');
    expect(answeredCard.getAttribute('data-status')).toBe('answered');
    expect(screen.getByTestId('operator-question-answer').textContent).toBe('#alerts');
    expect(screen.getByTestId('operator-question-answered-by').textContent).toBe(
      'Answered by user_1',
    );

    // The pending-state form is gone — no more fieldset, no Submit
    // button. This matches the resumed-turn UX: the user's answer is
    // pinned in the timeline and the agent's next message will land
    // below it once the server's resumeTurn fires.
    expect(screen.queryByTestId('operator-question-fieldset')).toBeNull();
    expect(screen.queryByTestId('operator-question-submit')).toBeNull();
  });
});
