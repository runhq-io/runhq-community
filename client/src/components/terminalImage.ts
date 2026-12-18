/** Read a Blob as base64 (without the `data:...;base64,` prefix). */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result as string;
      const base64 = result.split(',')[1];
      if (base64) resolve(base64);
      else reject(new Error('Failed to read image data'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Upload an image to the terminal's workspace and insert the returned file
 * path into the terminal input. Shared by the desktop paste handler and the
 * mobile accessory-bar attach button so both go through one code path.
 */
export async function uploadImageToTerminal(
  terminalId: string,
  blob: Blob,
  mimeType: string
): Promise<void> {
  const api = window.server?.terminal;
  if (!api?.uploadImage) {
    throw new Error('Terminal image upload unavailable');
  }
  const base64 = await blobToBase64(blob);
  const result = await api.uploadImage(terminalId, base64, mimeType);
  if (result.success && result.path) {
    await api.sendInput(terminalId, result.path);
    api.signalUserInput?.(terminalId);
  } else {
    throw new Error(result.error || 'Image upload failed');
  }
}
