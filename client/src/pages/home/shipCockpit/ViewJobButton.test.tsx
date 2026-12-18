// @vitest-environment jsdom
/**
 * ViewJobButton — per-server named-tab behavior. A plain click must open the
 * job in a window named after the SERVER (so every View job for that server
 * reuses one tab) and focus it; modified clicks keep default link handling.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ViewJobButton, serverJobWindowName } from './ViewJobButton';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderButton(props?: Partial<Parameters<typeof ViewJobButton>[0]>) {
  return render(
    <ViewJobButton serverId="s1" projectId="p1" jobId="job_42" {...props} />,
  );
}

describe('ViewJobButton', () => {
  it('stays a real link with the canonical job href (copy link / middle-click)', () => {
    renderButton();
    const link = screen.getByRole('link', { name: /View job/ });
    expect(link.getAttribute('href')).toBe('/server/s1/project/p1/jobs/job_42');
  });

  it('plain click opens the job in the server-named window and focuses it', () => {
    const focus = vi.fn();
    const open = vi
      .spyOn(window, 'open')
      .mockReturnValue({ focus } as unknown as Window);
    renderButton();
    fireEvent.click(screen.getByRole('link', { name: /View job/ }));
    expect(open).toHaveBeenCalledWith(
      '/server/s1/project/p1/jobs/job_42',
      serverJobWindowName('s1'),
    );
    expect(focus).toHaveBeenCalled();
  });

  it('same server → same window name, regardless of project/job', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    renderButton();
    fireEvent.click(screen.getByRole('link', { name: /View job/ }));
    cleanup();
    renderButton({ projectId: 'p2', jobId: 'job_43' });
    fireEvent.click(screen.getByRole('link', { name: /View job/ }));
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[0]![1]).toBe(open.mock.calls[1]![1]);
    expect(open.mock.calls[0]![0]).toBe('/server/s1/project/p1/jobs/job_42');
    expect(open.mock.calls[1]![0]).toBe('/server/s1/project/p2/jobs/job_43');
  });

  it('different servers → different window names', () => {
    expect(serverJobWindowName('s1')).not.toBe(serverJobWindowName('s2'));
  });

  it('a blocked popup (window.open → null) does not throw', () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    renderButton();
    expect(() =>
      fireEvent.click(screen.getByRole('link', { name: /View job/ })),
    ).not.toThrow();
  });

  it('modified clicks (ctrl/cmd/shift) keep default link behavior', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    renderButton();
    const link = screen.getByRole('link', { name: /View job/ });
    // Swallow the un-prevented click at the document level so jsdom does not
    // attempt a real navigation; this runs AFTER the component's handler.
    const swallow = (e: MouseEvent) => e.preventDefault();
    document.addEventListener('click', swallow);
    try {
      fireEvent.click(link, { ctrlKey: true });
      fireEvent.click(link, { metaKey: true });
      fireEvent.click(link, { shiftKey: true });
    } finally {
      document.removeEventListener('click', swallow);
    }
    expect(open).not.toHaveBeenCalled();
  });
});
