// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { uploadImageToTerminal } from './terminalImage';

function makePngBlob(): Blob {
  const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return new Blob([bytes], { type: 'image/png' });
}

describe('uploadImageToTerminal', () => {
  beforeEach(() => {
    (window as any).server = {
      terminal: {
        uploadImage: vi.fn().mockResolvedValue({ success: true, path: '/tmp/img-1.png' }),
        sendInput: vi.fn().mockResolvedValue({ success: true }),
        signalUserInput: vi.fn(),
      },
    };
  });
  afterEach(() => {
    delete (window as any).server;
  });

  it('uploads base64 then sends the returned path and signals input', async () => {
    await uploadImageToTerminal('term-1', makePngBlob(), 'image/png');
    const api = (window as any).server.terminal;
    expect(api.uploadImage).toHaveBeenCalledWith('term-1', expect.any(String), 'image/png');
    expect(api.sendInput).toHaveBeenCalledWith('term-1', '/tmp/img-1.png');
    expect(api.signalUserInput).toHaveBeenCalledWith('term-1');
  });

  it('throws when the server reports failure', async () => {
    (window as any).server.terminal.uploadImage.mockResolvedValue({ success: false, error: 'too big' });
    await expect(uploadImageToTerminal('term-1', makePngBlob(), 'image/png')).rejects.toThrow('too big');
  });

  it('throws when the terminal upload API is unavailable', async () => {
    delete (window as any).server.terminal.uploadImage;
    await expect(uploadImageToTerminal('term-1', makePngBlob(), 'image/png')).rejects.toThrow('unavailable');
  });
});
