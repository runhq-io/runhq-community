import React, { useEffect, useState } from 'react';
import { FileText, X } from 'lucide-react';
import type { PendingUpload } from '../hooks/useAttachmentUploads';

/**
 * A picked attachment that has not landed yet. Images preview straight from
 * the local file (no round-trip needed), other files show their name; a bar
 * along the bottom tracks this file's own upload, and the X drops it.
 */
export const PendingAttachmentThumb: React.FC<{
  upload: PendingUpload;
  onCancel: () => void;
  /** Tile size, matching the composer's landed thumbnails. */
  sizeClassName: string;
}> = ({ upload, onCancel, sizeClassName }) => {
  const { file, progress, started } = upload;
  const isImage = file.type.startsWith('image/');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!isImage) return;
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file, isImage]);

  const label = started ? `Uploading ${file.name}, ${progress}%` : `${file.name}, waiting to upload`;

  return (
    <div className="relative group" title={label}>
      <div className={`relative overflow-hidden rounded border border-slate-600 bg-slate-800 ${sizeClassName}`}>
        {isImage ? (
          previewUrl && <img src={previewUrl} alt={file.name} className="w-full h-full object-cover opacity-60" />
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center">
            <FileText className="w-6 h-6 mb-1 text-slate-400" />
            <span className="text-[9px] text-slate-400 px-1 text-center truncate w-full">{file.name}</span>
          </div>
        )}
        <div
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
          className="absolute inset-x-1 bottom-1 h-1 rounded-full bg-slate-900/70 overflow-hidden"
        >
          <div
            className={`h-full rounded-full transition-[width] duration-200 ${started ? 'bg-blue-500' : 'bg-slate-500'}`}
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>
      <button
        type="button"
        aria-label={`Remove ${file.name}`}
        onClick={onCancel}
        className="absolute -top-1.5 -right-1.5 w-4 h-4 bg-red-500 rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
      >
        <X className="w-2.5 h-2.5 text-white" />
      </button>
    </div>
  );
};
