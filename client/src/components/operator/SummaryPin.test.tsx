// @vitest-environment jsdom
/**
 * Component tests for SummaryPin (M8 D14).
 *
 * Mirrors the i18n-wrapper + fetch-stub pattern from
 * `QuestionCard.test.tsx`. Covers:
 *
 *   1. Auto-generated badge by default; flips to "Edited" when the
 *      snapshot prop carries `editedByUser=true` (the WS push that lands
 *      after a successful PATCH).
 *   2. Edit → Save flow PATCHes `/api/operator/summaries/:id` with the
 *      typed text and exits editing state on a 200.
 *   3. Cancel restores the original text and exits editing state without
 *      issuing a network call.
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
import { SummaryPin, type SummarySnapshot } from './SummaryPin';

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

function makeSummary(overrides: Partial<SummarySnapshot> = {}): SummarySnapshot {
  return {
    id: 'sum_1',
    summaryText: 'The team set up Postgres and the auth scaffold.',
    coversUntilSeq: 42,
    editedByUser: false,
    ...overrides,
  };
}

function setupFetchAndConnection(): Mock {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      summary: {
        id: 'sum_1',
        channelId: 'ch_1',
        messageId: 'msg_1',
        coversUntilSeq: 42,
        summaryText: 'overwritten',
        generatedAt: 0,
        supersededBy: null,
        editedByUser: true,
      },
    }),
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

describe('SummaryPin — badge', () => {
  it('renders the auto-generated badge by default and switches to the edited badge when the snapshot reports editedByUser=true', () => {
    setupFetchAndConnection();
    const { rerender } = render(withI18n(<SummaryPin summary={makeSummary()} />));

    // Auto-generated path — default snapshot.
    const card = screen.getByTestId('operator-summary-card');
    expect(card.getAttribute('data-edited-by-user')).toBe('false');
    const badge = screen.getByTestId('operator-summary-badge');
    expect(badge.getAttribute('data-edited-by-user')).toBe('false');
    expect(badge.textContent).toBe('Auto-generated');

    // Simulate the WS push that lands after a successful PATCH: same id,
    // new editedByUser flag, new text. SummaryPin re-renders entirely from
    // the new snapshot — the card flips its badge without any local state.
    rerender(
      withI18n(
        <SummaryPin
          summary={makeSummary({
            summaryText: 'manually rewritten by the user',
            editedByUser: true,
          })}
        />,
      ),
    );

    expect(
      screen.getByTestId('operator-summary-card').getAttribute('data-edited-by-user'),
    ).toBe('true');
    const updatedBadge = screen.getByTestId('operator-summary-badge');
    expect(updatedBadge.getAttribute('data-edited-by-user')).toBe('true');
    expect(updatedBadge.textContent).toBe('Edited');
    expect(screen.getByTestId('operator-summary-text').textContent).toBe(
      'manually rewritten by the user',
    );
    // Footer carries the seq watermark.
    expect(screen.getByTestId('operator-summary-footer').textContent).toBe(
      'Covers through 42',
    );
  });
});

describe('SummaryPin — Edit → Save', () => {
  it('PATCHes /api/operator/summaries/:id with the typed text and exits editing state on a 200', async () => {
    const fetchMock = setupFetchAndConnection();
    render(withI18n(<SummaryPin summary={makeSummary()} />));

    // Default: read-only with Edit button.
    expect(screen.getByTestId('operator-summary-edit').textContent).toBe('Edit');
    expect(screen.queryByTestId('operator-summary-textarea')).toBeNull();
    expect(screen.queryByTestId('operator-summary-save')).toBeNull();

    // Enter edit mode.
    fireEvent.click(screen.getByTestId('operator-summary-edit'));
    const textarea = screen.getByTestId('operator-summary-textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe(
      'The team set up Postgres and the auth scaffold.',
    );
    // Edit button is no longer in the DOM; Save + Cancel replace it.
    expect(screen.queryByTestId('operator-summary-edit')).toBeNull();
    expect(screen.getByTestId('operator-summary-save').textContent).toBe('Save');
    expect(screen.getByTestId('operator-summary-cancel').textContent).toBe('Cancel');

    fireEvent.change(textarea, { target: { value: 'New canonical summary.' } });
    fireEvent.click(screen.getByTestId('operator-summary-save'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/operator/summaries/sum_1');
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(init?.body as string)).toEqual({
      summaryText: 'New canonical summary.',
    });

    // After Save resolves the component returns to read-only state. The
    // textarea is gone; the displayed text still reflects the *snapshot*
    // (parent re-render on WS push will swap it — this test verifies the
    // local state-machine, not the WS plumbing).
    await waitFor(() =>
      expect(screen.queryByTestId('operator-summary-textarea')).toBeNull(),
    );
    expect(screen.getByTestId('operator-summary-edit')).toBeTruthy();
    expect(screen.getByTestId('operator-summary-text').textContent).toBe(
      'The team set up Postgres and the auth scaffold.',
    );
  });
});

describe('SummaryPin — Cancel', () => {
  it('restores the original text and exits editing state without firing a fetch', () => {
    const fetchMock = setupFetchAndConnection();
    render(withI18n(<SummaryPin summary={makeSummary()} />));

    fireEvent.click(screen.getByTestId('operator-summary-edit'));
    const textarea = screen.getByTestId('operator-summary-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'a half-typed edit' } });
    expect(textarea.value).toBe('a half-typed edit');

    fireEvent.click(screen.getByTestId('operator-summary-cancel'));

    // Read-only again.
    expect(screen.queryByTestId('operator-summary-textarea')).toBeNull();
    expect(screen.queryByTestId('operator-summary-save')).toBeNull();
    expect(screen.queryByTestId('operator-summary-cancel')).toBeNull();
    // Displayed text remains the original snapshot, not the abandoned draft.
    expect(screen.getByTestId('operator-summary-text').textContent).toBe(
      'The team set up Postgres and the auth scaffold.',
    );
    // Re-entering edit mode shows the *original* text, not the draft.
    fireEvent.click(screen.getByTestId('operator-summary-edit'));
    const reopened = screen.getByTestId(
      'operator-summary-textarea',
    ) as HTMLTextAreaElement;
    expect(reopened.value).toBe(
      'The team set up Postgres and the auth scaffold.',
    );

    // Crucially: no PATCH was issued.
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('SummaryPin — validation & error surfaces', () => {
  it('refuses to PATCH an empty summary and surfaces the validation message inline', () => {
    const fetchMock = setupFetchAndConnection();
    render(withI18n(<SummaryPin summary={makeSummary()} />));

    fireEvent.click(screen.getByTestId('operator-summary-edit'));
    const textarea = screen.getByTestId('operator-summary-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId('operator-summary-save'));

    const err = screen.getByTestId('operator-summary-error');
    expect(err.getAttribute('role')).toBe('alert');
    expect(err.textContent).toBe('Summary cannot be empty');
    expect(fetchMock).not.toHaveBeenCalled();
    // Still in edit mode — the user can fix it and retry.
    expect(screen.getByTestId('operator-summary-textarea')).toBeTruthy();
  });

  it('surfaces a server error message and keeps the textarea mounted so the user can retry', async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ error: 'Summary not found' }),
    });
    vi.stubGlobal('fetch', fetchMock);
    (window as unknown as { server?: unknown }).server = {
      connection: { buildUrl: (p: string) => p, getHeaders: () => ({}) },
    };

    render(withI18n(<SummaryPin summary={makeSummary()} />));

    fireEvent.click(screen.getByTestId('operator-summary-edit'));
    const textarea = screen.getByTestId('operator-summary-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'rewrite' } });
    fireEvent.click(screen.getByTestId('operator-summary-save'));

    await waitFor(() =>
      expect(screen.getByTestId('operator-summary-error').textContent).toBe(
        'Summary not found',
      ),
    );
    // Still in edit mode — error surface does not collapse the textarea.
    expect(screen.getByTestId('operator-summary-textarea')).toBeTruthy();
  });
});
