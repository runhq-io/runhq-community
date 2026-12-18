// @vitest-environment jsdom
/**
 * Component tests for QuestionCard (M8 D15).
 *
 * Mirrors the i18n-wrapper + fetch-stub pattern from
 * `ActiveGoalBanner.test.tsx` and the snapshot-shaped factory pattern from
 * `PlanCard.test.tsx`. Covers all three lifecycle states (`pending`,
 * `answered`, `expired`), the submit POST path (single-select, multiselect,
 * "Other" free-text), and validation + a11y guarantees.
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

function makeQuestion(overrides: Partial<QuestionSnapshot> = {}): QuestionSnapshot {
  return {
    id: 'qu_1',
    question: 'Which framework should we use?',
    options: ['React', 'Vue', 'Svelte'],
    multiselect: false,
    status: 'pending',
    ...overrides,
  };
}

/**
 * Common per-test setup. Stubs `fetch` (success by default) and the
 * `window.server.connection` shims used by `buildUrl` / `getHeaders` so
 * the POST round-trip uses a relative URL that's easy to assert against.
 */
function setupFetchAndConnection(): Mock {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({}),
  });
  vi.stubGlobal('fetch', fetchMock);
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

describe('QuestionCard — pending', () => {
  it('renders the header, question text, options fieldset, and Submit button; clicking Submit POSTs the selected answer', async () => {
    const fetchMock = setupFetchAndConnection();
    render(withI18n(<QuestionCard question={makeQuestion()} />));

    // Header + question.
    expect(screen.getByTestId('operator-question-header').textContent).toBe('Question');
    expect(screen.getByTestId('operator-question-text').textContent).toBe(
      'Which framework should we use?',
    );
    // Fieldset contains a radio per option (single-select) + "Other".
    const fieldset = screen.getByTestId('operator-question-fieldset');
    expect(fieldset.tagName.toLowerCase()).toBe('fieldset');
    expect(screen.getByTestId('operator-question-option-0').getAttribute('type')).toBe('radio');
    expect(screen.getByTestId('operator-question-option-1').getAttribute('type')).toBe('radio');
    expect(screen.getByTestId('operator-question-option-2').getAttribute('type')).toBe('radio');
    expect(screen.getByTestId('operator-question-option-other')).toBeTruthy();
    const submit = screen.getByTestId('operator-question-submit');
    expect(submit.textContent).toBe('Submit');

    // Pick "Vue" then submit.
    fireEvent.click(screen.getByTestId('operator-question-option-1'));
    fireEvent.click(submit);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/operator/questions/qu_1/answer');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(init?.body as string)).toEqual({ answer: 'Vue' });
  });
});

describe('QuestionCard — multiselect', () => {
  it('renders checkboxes (not radios) and submits the chosen values as an array', async () => {
    const fetchMock = setupFetchAndConnection();
    render(
      withI18n(
        <QuestionCard
          question={makeQuestion({
            multiselect: true,
            options: ['a', 'b', 'c'],
          })}
        />,
      ),
    );

    // Every option input must be a checkbox in multiselect mode.
    const inputs = [0, 1, 2].map((i) =>
      screen.getByTestId(`operator-question-option-${i}`),
    );
    for (const inp of inputs) {
      expect(inp.getAttribute('type')).toBe('checkbox');
    }
    // No "Other" branch in multiselect mode — keeps the answer shape simple.
    expect(screen.queryByTestId('operator-question-option-other')).toBeNull();

    fireEvent.click(inputs[0]); // a
    fireEvent.click(inputs[2]); // c
    fireEvent.click(screen.getByTestId('operator-question-submit'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/operator/questions/qu_1/answer');
    expect(JSON.parse(init?.body as string)).toEqual({ answer: ['a', 'c'] });
  });
});

describe('QuestionCard — "Other" free-text', () => {
  it('selecting Other reveals a text input; the typed string is submitted as the answer', async () => {
    const fetchMock = setupFetchAndConnection();
    render(withI18n(<QuestionCard question={makeQuestion()} />));

    // The free-text input is not in the DOM until "Other" is chosen.
    expect(screen.queryByTestId('operator-question-other-text')).toBeNull();
    fireEvent.click(screen.getByTestId('operator-question-option-other'));
    const otherInput = screen.getByTestId('operator-question-other-text') as HTMLInputElement;
    expect(otherInput.getAttribute('placeholder')).toBe('Type your answer…');

    fireEvent.change(otherInput, { target: { value: '  SolidJS  ' } });
    fireEvent.click(screen.getByTestId('operator-question-submit'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [, init] = fetchMock.mock.calls[0];
    // Trimmed — server should not see the user's accidental whitespace.
    expect(JSON.parse(init?.body as string)).toEqual({ answer: 'SolidJS' });
  });
});

describe('QuestionCard — answered', () => {
  it('renders a read-only card showing the answer and "Answered by {name}" attribution', () => {
    setupFetchAndConnection();
    render(
      withI18n(
        <QuestionCard
          question={makeQuestion({
            status: 'answered',
            answer: 'React',
            answeredBy: 'Alex',
          })}
        />,
      ),
    );

    const card = screen.getByTestId('operator-question-card');
    expect(card.getAttribute('data-status')).toBe('answered');
    // No interactive form / fieldset / submit button in the answered state.
    expect(screen.queryByTestId('operator-question-fieldset')).toBeNull();
    expect(screen.queryByTestId('operator-question-submit')).toBeNull();

    expect(screen.getByTestId('operator-question-answer').textContent).toBe('React');
    expect(screen.getByTestId('operator-question-answered-by').textContent).toBe(
      'Answered by Alex',
    );
  });

  it('joins multiselect array answers with commas for readability', () => {
    setupFetchAndConnection();
    render(
      withI18n(
        <QuestionCard
          question={makeQuestion({
            multiselect: true,
            status: 'answered',
            answer: ['React', 'Svelte'],
            answeredBy: 'Sam',
          })}
        />,
      ),
    );
    expect(screen.getByTestId('operator-question-answer').textContent).toBe(
      'React, Svelte',
    );
  });
});

describe('QuestionCard — expired', () => {
  it('renders a read-only card with the expired notice', () => {
    setupFetchAndConnection();
    render(
      withI18n(
        <QuestionCard question={makeQuestion({ status: 'expired' })} />,
      ),
    );
    const card = screen.getByTestId('operator-question-card');
    expect(card.getAttribute('data-status')).toBe('expired');
    expect(screen.queryByTestId('operator-question-fieldset')).toBeNull();
    expect(screen.queryByTestId('operator-question-submit')).toBeNull();
    expect(screen.getByTestId('operator-question-expired').textContent).toBe(
      'Question expired',
    );
  });
});

describe('QuestionCard — validation & a11y', () => {
  it('shows an error and does NOT POST when Submit is clicked with no selection', () => {
    const fetchMock = setupFetchAndConnection();
    render(withI18n(<QuestionCard question={makeQuestion()} />));

    fireEvent.click(screen.getByTestId('operator-question-submit'));
    const err = screen.getByTestId('operator-question-error');
    expect(err.getAttribute('role')).toBe('alert');
    expect(err.textContent).toBe('Please select an option');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows an error and does NOT POST when "Other" is selected but the text input is empty', () => {
    const fetchMock = setupFetchAndConnection();
    render(withI18n(<QuestionCard question={makeQuestion()} />));

    fireEvent.click(screen.getByTestId('operator-question-option-other'));
    fireEvent.click(screen.getByTestId('operator-question-submit'));
    expect(screen.getByTestId('operator-question-error').textContent).toBe(
      'Please select an option',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('focuses the first option on mount and submits the form via Enter inside the fieldset', async () => {
    const fetchMock = setupFetchAndConnection();
    render(withI18n(<QuestionCard question={makeQuestion()} />));

    // Focus lands on the first option for keyboard users.
    const first = screen.getByTestId('operator-question-option-0') as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(first));

    // Select an option then submit via the native form-submit pathway —
    // emulates pressing Enter while focused inside the form, which is what
    // browsers do.
    fireEvent.click(first);
    const form = first.closest('form');
    expect(form).not.toBeNull();
    fireEvent.submit(form!);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init?.body as string)).toEqual({ answer: 'React' });
  });

  it('surfaces a server error message and allows retry', async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ error: 'question already resolved' }),
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({}),
    });
    vi.stubGlobal('fetch', fetchMock);
    (window as unknown as { server?: unknown }).server = {
      connection: { buildUrl: (p: string) => p, getHeaders: () => ({}) },
    };

    render(withI18n(<QuestionCard question={makeQuestion()} />));
    fireEvent.click(screen.getByTestId('operator-question-option-0'));
    fireEvent.click(screen.getByTestId('operator-question-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('operator-question-error').textContent).toBe(
        'question already resolved',
      ),
    );

    // Retry — second click hits the success path and clears the request.
    fireEvent.click(screen.getByTestId('operator-question-submit'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
});
