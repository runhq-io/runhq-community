import { useEffect, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../../users/crmControls';
import { Folder, Home, X } from 'lucide-react';

interface DirEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

interface DirView {
  path: string;
  parent: string | null;
  entries: DirEntry[];
}

export interface FolderPickerModalProps {
  open: boolean;
  /** Initial path to display when opened. Empty falls back to homePath, then '/'. */
  initialPath: string;
  /**
   * "Home" anchor — typically the parent project's startingFolder. When set,
   * a Home button appears in the header and is the fallback for empty
   * initialPath. When unset, the modal falls back to '/'.
   */
  homePath?: string;
  /** Called when the user confirms a path. Caller is responsible for closing. */
  onPick: (path: string) => void;
  /** Called to close without confirming. */
  onClose: () => void;
}

function dirname(p: string): string | null {
  if (p === '/' || p === '') return null;
  const trimmed = p.endsWith('/') && p !== '/' ? p.slice(0, -1) : p;
  const idx = trimmed.lastIndexOf('/');
  if (idx <= 0) return '/';
  return trimmed.slice(0, idx);
}

function joinPath(parent: string, name: string): string {
  if (parent === '/') return '/' + name;
  return parent + '/' + name;
}

async function listDir(target: string): Promise<DirView> {
  const api = (typeof window !== 'undefined' ? (window as any).server?.files : null);
  if (!api?.listDir) {
    throw Object.assign(new Error('Not connected'), { code: 'NOT_CONNECTED' });
  }
  const result = await api.listDir(target);
  if (!result?.success) {
    throw Object.assign(new Error(result?.error || 'list failed'), { code: result?.error });
  }
  const entries: DirEntry[] = (result.files ?? []).map((f: any) => ({
    name: f.name,
    path: f.path,
    isDirectory: !!f.isDirectory,
  }));
  return { path: target, parent: dirname(target), entries };
}

export function FolderPickerModal({ open, initialPath, homePath, onPick, onClose }: FolderPickerModalProps) {
  const [path, setPath] = useState<string | null>(null);
  const [data, setData] = useState<DirView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [showHidden, setShowHidden] = useState(true);

  const navigate = useCallback(async (target: string) => {
    setLoading(true);
    setError(null);
    try {
      const view = await listDir(target);
      setData(view);
      setPath(view.path);
    } catch (err: any) {
      setData(null);
      setError(err?.code || err?.message || 'ERROR');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const initial = initialPath?.trim() || homePath?.trim() || '/';
    navigate(initial);
  }, [open, initialPath, homePath, navigate]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      // Stopped so Server settings' page-level Escape doesn't also close the page.
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [open, onClose]);

  if (!open) return null;

  const visibleEntries = (data?.entries ?? [])
    .filter(e => e.isDirectory)
    .filter(e => showHidden || !e.name.startsWith('.'));

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div
        className="absolute inset-0 bg-black/50"
        onClick={onClose}
        aria-label="Close"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-picker-title"
        className="relative mx-4 flex w-full max-w-xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-800 shadow-2xl"
        style={{ maxHeight: '80vh' }}
      >
        <div className="flex items-center justify-between gap-2 border-b border-slate-700/70 px-5 py-3.5">
          <h3 id="folder-picker-title" className="text-[15px] font-semibold text-slate-100">
            Pick a folder
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-2 border-b border-slate-700/70 px-5 py-2.5 text-sm">
          <Breadcrumbs path={path} onNavigate={navigate} />
          {homePath && (
            <button
              type="button"
              onClick={() => navigate(homePath)}
              title={`Go to ${homePath}`}
              className={`ml-auto ${SECONDARY_BUTTON}`}
            >
              <Home className="h-3.5 w-3.5" /> Home
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto bg-slate-900/60 py-1">
          {loading && <div className="px-5 py-3 text-sm text-slate-400">Loading…</div>}
          {!loading && error && (
            <div className="px-5 py-3 text-sm text-rose-300">{error}</div>
          )}
          {!loading && !error && data && (
            <ul>
              {data.parent !== null && (
                <li>
                  <button
                    type="button"
                    onClick={() => navigate(data.parent!)}
                    className="block w-full px-5 py-2 text-left text-sm text-slate-400 transition-colors hover:bg-slate-700/40"
                  >
                    .. (up one level)
                  </button>
                </li>
              )}
              {visibleEntries.map(e => (
                <li key={e.name}>
                  <button
                    type="button"
                    onClick={() => navigate(joinPath(data.path, e.name))}
                    className={`flex w-full items-center gap-2.5 px-5 py-2 text-left text-sm text-slate-200 transition-colors hover:bg-slate-700/40 ${
                      e.name.startsWith('.') ? 'opacity-60' : ''
                    }`}
                  >
                    <Folder className="h-4 w-4 shrink-0 text-slate-400" />
                    <span>{e.name}</span>
                  </button>
                </li>
              ))}
              {visibleEntries.length === 0 && (
                <li className="px-5 py-2 text-sm text-slate-400">(no folders)</li>
              )}
            </ul>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-slate-700/70 px-5 py-3 text-sm text-slate-300">
          <label className="flex items-center gap-1.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={showHidden}
              onChange={e => setShowHidden(e.target.checked)}
              aria-label="Show hidden"
            />
            <span>Show hidden</span>
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className={SECONDARY_BUTTON}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!path || !!error}
              onClick={() => {
                if (path) onPick(path);
              }}
              className={PRIMARY_BUTTON}
            >
              Pick
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function Breadcrumbs({
  path,
  onNavigate,
}: {
  path: string | null;
  onNavigate: (p: string) => void;
}) {
  if (!path) return <span className="text-slate-500">…</span>;
  if (path === '/') {
    return (
      <button
        type="button"
        onClick={() => onNavigate('/')}
        className="text-slate-300 hover:underline"
      >
        /
      </button>
    );
  }
  const segments = path.split('/');
  return (
    <div className="flex flex-wrap items-center gap-0.5 min-w-0">
      {segments.map((seg, i) => {
        const target = i === 0 ? '/' : segments.slice(0, i + 1).join('/') || '/';
        return (
          <span key={i} className="flex items-center gap-0.5">
            {i > 0 && <span className="text-slate-500">/</span>}
            <button
              type="button"
              onClick={() => onNavigate(target)}
              className="max-w-[8rem] truncate text-slate-300 hover:text-slate-100 hover:underline"
              title={seg || '/'}
            >
              {seg || '/'}
            </button>
          </span>
        );
      })}
    </div>
  );
}
