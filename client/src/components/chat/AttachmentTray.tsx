/**
 * AttachmentTray — what a composer shows above its input for its pending
 * attachments: the notices (a rejected file, a failed upload), then the
 * attachments themselves — an image as a thumbnail, a document as a chip
 * with its name and size — each with an × to take it out. And the drop
 * affordance the panel shows while files are dragged over it.
 *
 * Presentational over `useChatAttachments`: the same tray for the room
 * composer and a new chat's, so an attachment looks the same wherever it is
 * added.
 */
import { useTranslation } from 'react-i18next';
import { AlertTriangle, FileText, Paperclip, X } from 'lucide-react';
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, type AttachmentRejection, type PendingAttachment } from './pendingAttachments';

/** Whole megabytes, for the message that explains a size rejection. */
const MAX_ATTACHMENT_MB = Math.floor(MAX_ATTACHMENT_BYTES / (1024 * 1024));

const REJECTION_KEY: Record<AttachmentRejection['reason'], string> = {
  type: 'attachmentRejectedType',
  size: 'attachmentRejectedSize',
  count: 'attachmentRejectedCount',
  read: 'attachmentRejectedRead',
};

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface AttachmentTrayProps {
  attachments: readonly PendingAttachment[];
  rejections: readonly AttachmentRejection[];
  /** The name of the file whose upload failed, or null. */
  uploadError: string | null;
  onRemove: (id: string) => void;
  onDismissNotices: () => void;
}

export function AttachmentTray({ attachments, rejections, uploadError, onRemove, onDismissNotices }: AttachmentTrayProps) {
  const { t } = useTranslation('channels');
  const rejectionText = (r: AttachmentRejection) => t(REJECTION_KEY[r.reason], {
    name: r.name,
    max: r.reason === 'count' ? MAX_ATTACHMENTS : MAX_ATTACHMENT_MB,
  });
  return (
    <>
      {(uploadError || rejections.length > 0) && (
        <div role="alert" className="mb-2 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-xs text-amber-200">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <div className="flex-1 min-w-0 space-y-0.5">
            {uploadError && <p className="break-words">{t('attachmentUploadFailed', { name: uploadError })}</p>}
            {rejections.map((r, i) => (
              <p key={`${r.reason}-${r.name}-${i}`} className="break-words">{rejectionText(r)}</p>
            ))}
          </div>
          <button type="button" onClick={onDismissNotices} aria-label={t('dismissAttachmentNotice')} title={t('dismissAttachmentNotice')}
            className="shrink-0 p-0.5 text-amber-300 hover:text-amber-100 transition-colors">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {attachments.length > 0 && (
        <div className="pb-2 flex flex-wrap gap-2">
          {attachments.map((a) => (
            <div key={a.id} data-testid={`attachment-preview-${a.id}`} data-kind={a.kind} className="relative">
              {a.kind === 'image' ? (
                a.dataUrl ? (
                  <img src={a.dataUrl} alt={a.name} title={a.name}
                    className="h-24 w-24 object-cover rounded border border-slate-600" />
                ) : (
                  <div className="h-24 w-24 rounded border border-slate-600 bg-slate-800 flex items-center justify-center">
                    <div className="w-4 h-4 border-2 border-slate-600 border-t-slate-300 rounded-full animate-spin" />
                  </div>
                )
              ) : (
                <div title={a.name} className="h-12 max-w-[14rem] pl-2 pr-5 rounded border border-slate-600 bg-slate-800 flex items-center gap-2">
                  <FileText className="w-4 h-4 shrink-0 text-slate-400" />
                  <div className="min-w-0">
                    <p className="text-xs text-slate-200 truncate">{a.name}</p>
                    <p className="text-[10px] text-slate-500">{a.dataUrl ? formatFileSize(a.size) : '…'}</p>
                  </div>
                </div>
              )}
              <button type="button" onClick={() => onRemove(a.id)}
                aria-label={t('removeAttachment', { name: a.name })} title={t('removeAttachment', { name: a.name })}
                className="absolute -top-1 -right-1 p-0.5 bg-red-300 hover:bg-red-200 text-slate-950 rounded-full transition-colors">
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * The overlay a panel shows while files are dragged over it.
 * pointer-events-none is load-bearing: an overlay that accepts pointer
 * events eats the dragleave and the drop itself.
 */
export function DropAffordance() {
  const { t } = useTranslation('channels');
  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center rounded-lg border-2 border-dashed border-blue-500 bg-slate-900/80 pointer-events-none">
      <div className="flex items-center gap-2 text-sm font-medium text-blue-300">
        <Paperclip className="w-5 h-5" />
        <span>{t('dropFilesToAttach')}</span>
      </div>
    </div>
  );
}
