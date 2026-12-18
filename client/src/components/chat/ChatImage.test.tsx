// @vitest-environment jsdom
/**
 * Room uploads behind auth: the picture is fetched through the JS client
 * (Bearer header + machine routing) and shown from an object URL that is
 * revoked when the element goes; a fetch that fails is a chip, not a broken
 * image; a document is fetched on the click that asks for it.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react';
import enChannels from '../../../../packages/ui/src/i18n/locales/en/channels.json';
import { ChatImage, ChatFileChip } from './ChatImage';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const raw = (enChannels as Record<string, string>)[key];
      if (raw === undefined) throw new Error(`Missing i18n key in en/channels.json: ${key}`);
      return raw;
    },
  }),
}));

const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;
let fetchUpload: ReturnType<typeof vi.fn>;
let createObjectURL: ReturnType<typeof vi.fn>;
let revokeObjectURL: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchUpload = vi.fn();
  (window as unknown as { server: unknown }).server = { chat: { fetchUpload } };
  createObjectURL = vi.fn().mockReturnValue('blob:http://localhost/u1');
  revokeObjectURL = vi.fn();
  URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL;
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { server?: unknown }).server;
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
});

describe('ChatImage', () => {
  it('shows a placeholder, then the fetched blob, and revokes the URL on unmount', async () => {
    const blob = new Blob(['png'], { type: 'image/png' });
    fetchUpload.mockResolvedValue(blob);
    const { unmount } = render(<ChatImage fileRef="c1/img-1.png" alt="Uploaded image" />);
    expect(screen.getByTestId('chat-image-loading')).toBeTruthy();
    expect(fetchUpload).toHaveBeenCalledWith('c1/img-1.png');

    const img = await screen.findByRole('img', { name: 'Uploaded image' }) as HTMLImageElement;
    expect(img.src).toBe('blob:http://localhost/u1');
    expect(createObjectURL).toHaveBeenCalledWith(blob);

    // Click opens the picture itself, not the authed route — in an <img> on a
    // blank tab, never with the blob as the tab's address (src/lib/openImage.ts).
    const tab = document.implementation.createHTMLDocument('');
    const open = vi.spyOn(window, 'open').mockImplementation(() => ({ document: tab, opener: window }) as unknown as Window);
    fireEvent.click(img);
    expect(open).toHaveBeenCalledWith('', '_blank');
    expect(tab.querySelector('img')?.getAttribute('src')).toBe('blob:http://localhost/u1');

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:http://localhost/u1');
  });

  it('shows an "image unavailable" chip when the fetch fails', async () => {
    fetchUpload.mockRejectedValue(new Error('Failed to load upload (403)'));
    render(<ChatImage fileRef="c1/gone.png" alt="Uploaded image" />);
    const chip = await screen.findByTestId('chat-image-unavailable');
    expect(chip.textContent).toContain('Image unavailable');
    expect(screen.queryByRole('img', { name: 'Uploaded image' })).toBeNull();
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('revokes the old URL and fetches again when the ref changes', async () => {
    fetchUpload.mockResolvedValue(new Blob(['a']));
    const { rerender } = render(<ChatImage fileRef="c1/a.png" alt="A" />);
    await screen.findByRole('img', { name: 'A' });
    createObjectURL.mockReturnValue('blob:http://localhost/u2');
    rerender(<ChatImage fileRef="c1/b.png" alt="B" />);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:http://localhost/u1');
    const img = await screen.findByRole('img', { name: 'B' }) as HTMLImageElement;
    expect(img.src).toBe('blob:http://localhost/u2');
    expect(fetchUpload).toHaveBeenLastCalledWith('c1/b.png');
  });
});

describe('ChatFileChip', () => {
  it('fetches nothing on mount; the first click loads the bytes and saves them under the file name', async () => {
    fetchUpload.mockResolvedValue(new Blob(['%PDF']));
    const clicked: HTMLAnchorElement[] = [];
    const nativeClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) { clicked.push(this); };
    try {
      render(<ChatFileChip fileRef="c1/file-1-ab-report.pdf" name="report.pdf" />);
      expect(fetchUpload).not.toHaveBeenCalled();
      const link = screen.getByTestId('chat-file-link') as HTMLAnchorElement;
      expect(link.textContent).toContain('report.pdf');

      await act(async () => { fireEvent.click(link); });
      expect(fetchUpload).toHaveBeenCalledWith('c1/file-1-ab-report.pdf');
      await waitFor(() => expect(clicked).toHaveLength(1));
      expect(clicked[0].getAttribute('href')).toBe('blob:http://localhost/u1');
      expect(clicked[0].download).toBe('report.pdf');
      // Once loaded the chip is a plain download link to the blob.
      expect(link.getAttribute('href')).toBe('blob:http://localhost/u1');
    } finally {
      HTMLAnchorElement.prototype.click = nativeClick;
    }
  });

  it('reads "File unavailable" when the fetch fails', async () => {
    fetchUpload.mockRejectedValue(new Error('404'));
    render(<ChatFileChip fileRef="c1/file-1-ab-x.zip" name="x.zip" />);
    await act(async () => { fireEvent.click(screen.getByTestId('chat-file-link')); });
    await waitFor(() => expect(screen.getByTestId('chat-file-link').textContent).toContain('File unavailable'));
  });
});
