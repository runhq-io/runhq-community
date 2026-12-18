/**
 * A room upload in the message list — a picture shown inline, a document
 * offered as a download — both fetched with the session's auth (see
 * useAuthedUpload for why a bare `src`/`href` cannot be).
 */
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileText, ImageOff, Loader2 } from 'lucide-react';
import { useAuthedUpload } from './useAuthedUpload';
import { openImageInNewTab } from '../../lib/openImage';

export interface ChatImageProps {
  /** The upload's `channelId/filename` ref from its `[chat-image:…]` marker. */
  fileRef: string;
  alt: string;
}

/**
 * An inline picture: a muted placeholder while it loads, the picture once
 * it has, a small chip when it cannot be shown. Click opens the picture
 * itself — the blob URL — in a new tab.
 */
export const ChatImage: React.FC<ChatImageProps> = ({ fileRef, alt }) => {
  const { t } = useTranslation('channels');
  const url = useAuthedUpload(fileRef);
  if (url === null) {
    return (
      <span data-testid="chat-image-unavailable"
        className="inline-flex items-center gap-1.5 mt-1 px-2 py-1 rounded border border-slate-700 bg-slate-800/60 text-xs text-slate-500">
        <ImageOff className="w-3.5 h-3.5 shrink-0" />
        {t('imageUnavailable')}
      </span>
    );
  }
  if (url === undefined) {
    return <span data-testid="chat-image-loading" role="img" aria-label={t('loadingImage')} className="block w-48 h-24 rounded mt-1 bg-slate-800 animate-pulse" />;
  }
  return (
    <img src={url} alt={alt}
      className="max-w-[min(24rem,100%)] max-h-64 rounded mt-1 cursor-pointer"
      onClick={() => openImageInNewTab(url)} />
  );
};

export interface ChatFileChipProps {
  /** The upload's `channelId/filename` ref from its `[chat-file:…]` marker. */
  fileRef: string;
  /** The name the file is saved under — the user's own, which the upload kept. */
  name: string;
}

/**
 * A document, fetched only when asked for: the first click loads the bytes
 * (a chip on a busy room must not pull every attachment on mount) and
 * saves them under the file's name; once loaded the chip is a plain
 * download link to the blob.
 */
export const ChatFileChip: React.FC<ChatFileChipProps> = ({ fileRef, name }) => {
  const { t } = useTranslation('channels');
  const [wanted, setWanted] = useState(false);
  const url = useAuthedUpload(fileRef, wanted);
  // The click that asked for the bytes should end in a download, not in a
  // link that is now ready for a second click.
  useEffect(() => {
    if (!wanted || !url) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [wanted, url, name]);
  const failed = wanted && url === null;
  const loading = wanted && url === undefined;
  return (
    <a href={url ?? '#'} download={name} rel="noreferrer"
      data-testid="chat-file-link"
      aria-disabled={failed || undefined}
      onClick={(e) => {
        if (url) return;
        e.preventDefault();
        if (!failed) setWanted(true);
      }}
      className={`inline-flex items-center gap-1.5 mt-1 mr-1 px-2 py-1 rounded border border-slate-600 bg-slate-800 text-xs transition-colors ${
        failed ? 'text-slate-500 cursor-default' : 'text-slate-200 hover:bg-slate-700 hover:text-white'
      }`}>
      {loading
        ? <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin text-slate-400" />
        : <FileText className="w-3.5 h-3.5 shrink-0 text-slate-400" />}
      <span className="truncate max-w-[16rem]">{failed ? t('fileUnavailable') : name}</span>
    </a>
  );
};
