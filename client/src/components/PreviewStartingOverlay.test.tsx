// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { PreviewStartingOverlay } from './PreviewStartingOverlay';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts && 'seconds' in opts) return `${key}:${opts.seconds}`;
      return key;
    },
  }),
}));

afterEach(() => cleanup());

describe('PreviewStartingOverlay', () => {
  it('renders nothing when status is idle', () => {
    const { container } = render(
      <PreviewStartingOverlay
        status="idle"
        giveUpReason={null}
        elapsedSec={0}
        onRetry={() => undefined}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders title and elapsed seconds when starting', () => {
    render(
      <PreviewStartingOverlay
        status="starting"
        giveUpReason={null}
        elapsedSec={7}
        onRetry={() => undefined}
      />,
    );
    expect(screen.getByText('previewStartingTitle')).toBeTruthy();
    expect(screen.getByText('previewStartingRetrying:7')).toBeTruthy();
  });

  it('renders the stopped state with a Try again button when sessions exited', () => {
    const onRetry = vi.fn();
    render(
      <PreviewStartingOverlay
        status="gave-up"
        giveUpReason="sessions-exited"
        elapsedSec={12}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByText('previewStoppedTitle')).toBeTruthy();
    expect(screen.getByText('previewStoppedDetail')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'previewTryAgain' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders the timeout state with a Keep waiting button after the ceiling', () => {
    const onRetry = vi.fn();
    render(
      <PreviewStartingOverlay
        status="gave-up"
        giveUpReason="timeout"
        elapsedSec={300}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByText('previewTimeoutTitle')).toBeTruthy();
    expect(screen.getByText('previewTimeoutDetail')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'previewKeepWaiting' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
