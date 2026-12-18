import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Download, ExternalLink, Image as ImageIcon, Trash2 } from 'lucide-react';
import { copyImageToClipboard } from '../../lib/clipboard';
import { saveImage } from '../../lib/saveImage';
import { openImageInNewTab } from '../../lib/openImage';

export interface ImageContextMenuTarget {
  x: number;
  y: number;
  /** Displayable URL — a blob URL when the media was fetched with auth. */
  src: string;
  /**
   * The original server URL when it differs from `src` (authed media).
   * Location/path-based actions (Copy location, Delete) use this; visual
   * actions (Copy image, Save image, Show original) use the displayable `src`.
   */
  originalSrc?: string;
  /** The name "Save image" downloads under; a timestamped one when absent. */
  fileName?: string | null;
}

/** What an action did, for the host's transient feedback. */
export type ImageActionResult = { action: 'copy' | 'save'; ok: boolean };

const ITEM_CLS = 'w-full flex items-center gap-2 px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-600';

/** Gap kept between the menu and the window edge when it is pushed back on-screen. */
const EDGE_MARGIN_PX = 8;

/**
 * A `blob:` or `data:` URL names bytes inside this page — pasted anywhere
 * else it points at nothing — so "Copy location" is only offered for a real
 * address.
 */
function isShareableLocation(url: string): boolean {
  return !url.startsWith('blob:') && !url.startsWith('data:');
}

/**
 * Right-click menu for chat images — message thumbnails, markdown images, the
 * Claude Code Formatted view's pictures, and every one of their expanded
 * views. The app suppresses the native browser context menu globally
 * (App.tsx), so without "Copy image" / "Save image" here the only way to get
 * a picture out was opening the original in a new tab first.
 *
 * Portalled to `<body>` above every lightbox (the Formatted view's sits at
 * z-[9999]) so it works identically over a thumbnail and over the zoomed
 * picture, and is clamped into the window so a right-click near the bottom or
 * right edge never opens a menu that is half off-screen. Extracted from
 * ToolAgentChat so the menu is unit-testable without mounting the full chat
 * (store-heavy) component.
 */
export const ImageContextMenu: React.FC<{
  target: ImageContextMenuTarget;
  onClose: () => void;
  /** Receives the outcome of "Copy image" / "Save image" so the host can show feedback. */
  onResult: (result: ImageActionResult) => void;
  /** When provided, shows a "Delete" item (server-backed images only). */
  onDelete?: (src: string) => void;
}> = ({ target, onClose, onResult, onDelete }) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: target.x, top: target.y });
  const location = target.originalSrc ?? target.src;

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const { width, height } = menu.getBoundingClientRect();
    setPosition({
      left: Math.max(EDGE_MARGIN_PX, Math.min(target.x, window.innerWidth - width - EDGE_MARGIN_PX)),
      top: Math.max(EDGE_MARGIN_PX, Math.min(target.y, window.innerHeight - height - EDGE_MARGIN_PX)),
    });
  }, [target.x, target.y]);

  return createPortal(
    <>
      <div
        data-testid="image-context-menu-backdrop"
        className="fixed inset-0 z-[10000]"
        onClick={(e) => { e.stopPropagation(); onClose(); }}
        onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onClose(); }}
      />
      <div
        ref={menuRef}
        role="menu"
        className="fixed bg-slate-700 rounded-lg shadow-lg overflow-hidden border border-slate-600 z-[10000] min-w-[160px]"
        style={position}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          role="menuitem"
          onClick={() => {
            const { src } = target;
            onClose();
            void copyImageToClipboard(src).then((ok) => onResult({ action: 'copy', ok }));
          }}
          className={ITEM_CLS}
        >
          <ImageIcon className="w-3.5 h-3.5" />
          <span>Copy image</span>
        </button>
        <button
          role="menuitem"
          onClick={() => {
            const { src, fileName } = target;
            onClose();
            void saveImage(src, fileName).then((ok) => onResult({ action: 'save', ok }));
          }}
          className={ITEM_CLS}
        >
          <Download className="w-3.5 h-3.5" />
          <span>Save image</span>
        </button>
        <button
          role="menuitem"
          onClick={() => {
            openImageInNewTab(target.src);
            onClose();
          }}
          className={ITEM_CLS}
        >
          <ExternalLink className="w-3.5 h-3.5" />
          <span>Show original</span>
        </button>
        {isShareableLocation(location) && (
          <button
            role="menuitem"
            onClick={() => {
              navigator.clipboard.writeText(location);
              onClose();
            }}
            className={ITEM_CLS}
          >
            <Copy className="w-3.5 h-3.5" />
            <span>Copy location</span>
          </button>
        )}
        {onDelete && (
          <button
            role="menuitem"
            onClick={() => {
              onClose();
              onDelete(location);
            }}
            className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-red-400 hover:bg-slate-600"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Delete</span>
          </button>
        )}
      </div>
    </>,
    document.body,
  );
};

/** How long the "Image copied" / "Save failed" notice stays up. */
const NOTICE_MS = 2000;

const FAILED_TEXT: Record<ImageActionResult['action'], string> = {
  copy: 'Copy failed',
  save: 'Save failed',
};

/**
 * The image menu plus its feedback, for a surface to host once: `open` is the
 * `onContextMenu` handler for any picture on it, `show` opens the menu from a
 * target already built (for callers outside React's render, like markdown
 * component maps), and `element` renders the menu and the notice.
 *
 * A successful save says nothing — the browser's own download UI already
 * does — so only a copy, or a failure, raises the notice.
 */
export function useImageContextMenu(options: { onDelete?: (src: string) => void } = {}) {
  const [target, setTarget] = useState<ImageContextMenuTarget | null>(null);
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null);
  const noticeTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);

  const onResult = useCallback(({ action, ok }: ImageActionResult) => {
    if (action === 'save' && ok) return;
    setNotice({ text: ok ? 'Image copied' : FAILED_TEXT[action], ok });
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), NOTICE_MS);
  }, []);

  const open = useCallback((e: React.MouseEvent, image: Omit<ImageContextMenuTarget, 'x' | 'y'>) => {
    e.preventDefault();
    // A picture inside a lightbox must not also reach the lightbox's own handlers.
    e.stopPropagation();
    setTarget({ x: e.clientX, y: e.clientY, ...image });
  }, []);

  const close = useCallback(() => setTarget(null), []);

  const element = (
    <>
      {target && (
        <ImageContextMenu target={target} onClose={close} onResult={onResult} onDelete={options.onDelete} />
      )}
      {notice && createPortal(
        <div
          role="status"
          className={`fixed bottom-6 left-1/2 -translate-x-1/2 z-[10000] px-3 py-2 rounded-lg text-sm border ${
            notice.ok
              ? 'bg-green-500/15 text-green-400 border-green-500/30'
              : 'bg-red-500/15 text-red-400 border-red-500/30'
          }`}
        >
          {notice.text}
        </div>,
        document.body,
      )}
    </>
  );

  return { open, show: setTarget, element };
}
