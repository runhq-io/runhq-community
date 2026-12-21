import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  FolderOpen,
  FileText,
  File,
  RefreshCw,
  ChevronRight,
  ArrowUp,
  ArrowLeft,
  FileCode,
  FileJson,
  Image,
  Loader2,
  X,
  Trash2,
  Pencil,
  Copy,
  Check,
  FolderPlus,
  FilePlus,
  Home,
  ArrowUpDown,
  ArrowDownAZ,
  ArrowUpAZ,
  Save,
  Upload,
  Download,
  Search,
  WrapText,
  ListOrdered,
} from 'lucide-react';
import { PanelGroup, Panel, PanelResizeHandle } from 'react-resizable-panels';
// Lazy: CodeMirror + its language grammars are ~950 KB and are only needed once
// a file is actually opened here. See ./codeEditor/LazyCodeEditor.
import LazyCodeEditor, { type CodeEditorHandle } from './codeEditor/LazyCodeEditor';
import { useWordWrap } from './codeEditor/useWordWrap';
import { useIsMobile } from '../hooks/useIsMobile';
import { useProjectBaseDir } from '@runhq/ui';
import { activeRowClass, IDLE_ROW_CLASS, MENU_ITEM, MENU_ITEM_DANGER, MENU_SURFACE } from './shell/shellStyles';
import { EditorButton } from './users/crmControls';
import { inputClass } from './settings/settingsForm';
import { collectDroppedFiles, type DroppedUpload } from '../lib/dropUpload';
import { copyTextToClipboard } from '../lib/clipboard';
import { useRecentFileLocations } from '../hooks/useRecentFileLocations';
import { PathBarInput } from './PathBarInput';
import type { FilesOpenRequest } from './files/filesOpenRequests';

interface WorkerFile {
  name: string;
  path: string;
  isDirectory: boolean;
  size?: number;
  createdAt?: number;
  updatedAt?: number;
}

// Sort column and direction
type SortColumn = 'name' | 'size' | 'createdAt' | 'updatedAt';
type SortDirection = 'asc' | 'desc';

// Format relative time (e.g., "5m ago", "2h ago", "3d ago")
const formatRelativeTime = (timestamp?: number): string => {
  if (!timestamp) return '';
  const now = Date.now();
  const diff = now - timestamp;

  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return `${seconds}s ago`;

  const minutes = Math.floor(diff / (1000 * 60));
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(diff / (1000 * 60 * 60));
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(diff / (1000 * 60 * 60 * 24));
  if (days < 30) return `${days}d ago`;

  const months = Math.floor(diff / (1000 * 60 * 60 * 24 * 30));
  return `${months}mo ago`;
};

interface WorkerFilesPanelProps {
  agentId?: string;
  serverId?: string;
  rootPath?: string; // When provided, start browsing at this path instead of fetching from server
  browsePath?: string; // When provided, navigate to this path (can change dynamically)
  highlightFile?: string; // When provided, pre-select this file after navigating to browsePath
  onBrowsePathConsumed?: () => void; // Called after browsePath is consumed, so parent can reset it for future navigations
  /** A file asked for from elsewhere (a file link in chat): opened, at its line, as soon as it arrives. */
  openRequest?: FilesOpenRequest;
  /** Called with `openRequest` once it has been taken, so the asker can drop it. */
  onOpenRequestHandled?: (request: FilesOpenRequest) => void;
  hideHeader?: boolean; // Suppress the internal "Files" header when a parent already labels this panel
}

// Extensions shown inline as media rather than read as text — the server's
// MEDIA_MIME_TYPES, which its raw-file endpoints serve with a real
// Content-Type. Kept lowercase for case-insensitive matching.
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'ico', 'avif']);
// `.webm` is served as audio/webm, but a <video> plays an audio-only file
// too, while an <audio> drops the picture of a screen recording.
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'm4a']);

type MediaKind = 'image' | 'video' | 'audio';

/** How a file is shown when it is media, or null when it is read as text. */
const mediaKindOf = (name: string): MediaKind | null => {
  const ext = name.split('.').pop()?.toLowerCase();
  if (!ext) return null;
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  return null;
};

// Get appropriate icon for file type
const getFileIcon = (name: string): React.FC<{ className?: string }> => {
  const ext = name.split('.').pop()?.toLowerCase();
  if (ext && IMAGE_EXTENSIONS.has(ext)) return Image;
  switch (ext) {
    case 'md':
      return FileText;
    case 'json':
      return FileJson;
    case 'ts':
    case 'tsx':
    case 'js':
    case 'jsx':
      return FileCode;
    default:
      return File;
  }
};

// Format file size
const formatSize = (bytes?: number): string => {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

// Context menu state type
interface ContextMenuState {
  visible: boolean;
  x: number;
  y: number;
  file: WorkerFile | null;
}

// Selection box for rectangle selection
interface SelectionBox {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
}

// Normalize path to use forward slashes (for server paths)
const normalizePath = (p: string): string => p.replace(/\\/g, '/');

// Join path segments with forward slashes (for server paths)
const joinPath = (...segments: string[]): string =>
  segments.filter(Boolean).join('/').replace(/\/+/g, '/');

// Get parent directory path
const getParentPath = (p: string): string | null => {
  const normalized = normalizePath(p);

  // Already at root
  if (normalized === '/' || normalized === '') return null;

  // Windows drive root (e.g., "C:" or "C:/")
  if (/^[a-zA-Z]:[\\/]?$/.test(normalized)) return null;

  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return null;

  // Check if Windows path (has drive letter)
  const isWindows = /^[a-zA-Z]:/.test(parts[0]);

  if (parts.length === 1) {
    // Unix: /app -> /
    // Windows: C: -> null (already at root)
    return isWindows ? null : '/';
  }

  parts.pop();

  if (isWindows) {
    return parts.join('/');
  } else {
    return '/' + parts.join('/');
  }
};

// Check if a path is a local absolute path (Windows drive letter or Unix root)
const isLocalAbsolutePath = (p: string): boolean => {
  return /^[a-zA-Z]:/.test(p) || (p.startsWith('/') && !p.startsWith('//'));
};

export const WorkerFilesPanel: React.FC<WorkerFilesPanelProps> = ({ agentId, rootPath, browsePath, highlightFile, onBrowsePathConsumed, openRequest, onOpenRequestHandled, hideHeader }) => {
  const projectBaseDir = useProjectBaseDir();
  const [files, setFiles] = useState<WorkerFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Restore persisted state from sessionStorage (per agent/channel)
  const storageKey = agentId ? `files_state_${agentId}` : null;
  const savedState = useMemo(() => {
    if (!storageKey) return null;
    try {
      const raw = sessionStorage.getItem(storageKey);
      return raw ? JSON.parse(raw) as { previewFile?: string; currentPath?: string } : null;
    } catch { return null; }
  }, [storageKey]);

  // currentPath is the relative path within the server (empty = root)
  // Always uses forward slashes
  const [currentPath, setCurrentPath] = useState<string>(savedState?.currentPath || '');

  // pathInput is what the user sees/edits in the path bar
  const [pathInput, setPathInput] = useState<string>('');

  // When localBrowsePath is set, we're browsing the client's local filesystem
  // This is separate from server browsing
  const [localBrowsePath, setLocalBrowsePath] = useState<string | null>(rootPath || null);

  // The server root path from server (for display purposes only)
  const [serverRootPath, setServerRootPath] = useState<string | null>(rootPath || null);

  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [lastSelectedFile, setLastSelectedFile] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<string | null>(savedState?.previewFile || null);
  const [fileContent, setFileContent] = useState<string | null>(null);
  // The open file as inline media (image, video, audio); null when it is not
  // media. `url` is always created via URL.createObjectURL and revoked by the
  // cleanup effect below.
  const [previewMedia, setPreviewMedia] = useState<{ url: string; kind: MediaKind } | null>(null);
  const [loadingContent, setLoadingContent] = useState(false);
  // Imperative handle into the open editor (find/replace, go-to-line) + the
  // persisted soft-wrap preference, both driven by the editor toolbar.
  const editorRef = useRef<CodeEditorHandle | null>(null);
  // Bumped when the editor's handle arrives: the editor is a lazy chunk, so on
  // a first open it is not there yet when a pending line jump first looks.
  const [editorReady, setEditorReady] = useState(0);
  const attachEditor = useCallback((handle: CodeEditorHandle | null) => {
    editorRef.current = handle;
    if (handle) setEditorReady((n) => n + 1);
  }, []);
  const [wordWrap, toggleWordWrap] = useWordWrap();
  const [contextMenu, setContextMenu] = useState<ContextMenuState>({ visible: false, x: 0, y: 0, file: null });
  // Transient result of "Copy Location", shown in place of the menu item's
  // label until the menu auto-closes.
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const copyStatusTimer = useRef<number | null>(null);
  const [renameDialog, setRenameDialog] = useState<{ visible: boolean; file: WorkerFile | null; newName: string }>({ visible: false, file: null, newName: '' });
  const [newFolderDialog, setNewFolderDialog] = useState<{ visible: boolean; name: string }>({ visible: false, name: '' });
  const [newFileDialog, setNewFileDialog] = useState<{ visible: boolean; name: string }>({ visible: false, name: '' });
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const fileListRef = useRef<HTMLDivElement>(null);
  const fileRowRefs = useRef<Map<string, HTMLElement>>(new Map());
  const [sortColumn, setSortColumn] = useState<SortColumn>('name');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [editedContent, setEditedContent] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
  const [isSelecting, setIsSelecting] = useState(false);
  const justFinishedSelecting = useRef(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const dragCounterRef = useRef(0);

  const isModified = editedContent !== null && editedContent !== fileContent;
  const isLocalMode = localBrowsePath !== null;
  const isMobile = useIsMobile();
  // Desktop shows the explorer and the open file side-by-side (resizable);
  // mobile keeps the stacked view where the editor replaces the list.
  const splitMode = previewFile !== null && !isMobile;

  // Persist preview file and current path to sessionStorage so switching jobs restores state
  useEffect(() => {
    if (!storageKey) return;
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({ previewFile, currentPath }));
    } catch {}
  }, [storageKey, previewFile, currentPath]);

  // Revoke the previous media preview blob URL whenever it changes or the
  // component unmounts, so we don't leak browser-allocated object URLs.
  useEffect(() => {
    if (!previewMedia) return;
    return () => URL.revokeObjectURL(previewMedia.url);
  }, [previewMedia]);

  // When the open preview file is closed by any of the navigation/refresh/back
  // handlers, drop the image URL too so the cleanup above runs.
  useEffect(() => {
    if (previewFile === null && previewMedia !== null) {
      setPreviewMedia(null);
    }
  }, [previewFile, previewMedia]);

  // Sort files: folders always first, then by selected column
  const sortedFiles = useMemo(() => {
    const sorted = [...files].sort((a, b) => {
      if (a.isDirectory && !b.isDirectory) return -1;
      if (!a.isDirectory && b.isDirectory) return 1;

      let comparison = 0;
      switch (sortColumn) {
        case 'name':
          comparison = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
          break;
        case 'size':
          comparison = (a.size ?? 0) - (b.size ?? 0);
          break;
        case 'createdAt':
          comparison = (a.createdAt ?? 0) - (b.createdAt ?? 0);
          break;
        case 'updatedAt':
          comparison = (a.updatedAt ?? 0) - (b.updatedAt ?? 0);
          break;
      }

      return sortDirection === 'asc' ? comparison : -comparison;
    });
    return sorted;
  }, [files, sortColumn, sortDirection]);

  const handleSort = useCallback((column: SortColumn) => {
    if (sortColumn === column) {
      setSortDirection(prev => prev === 'asc' ? 'desc' : 'asc');
    } else {
      setSortColumn(column);
      setSortDirection('asc');
    }
  }, [sortColumn]);

  const getSortIcon = useCallback((column: SortColumn) => {
    if (sortColumn !== column) {
      return <ArrowUpDown className="w-3 h-3 opacity-40" />;
    }
    return sortDirection === 'asc'
      ? <ArrowUpAZ className="w-3 h-3" />
      : <ArrowDownAZ className="w-3 h-3" />;
  }, [sortColumn, sortDirection]);

  // Fetch server root path on mount (for display only)
  // When rootPath prop is provided, use it directly instead of querying server
  useEffect(() => {
    if (rootPath) {
      setServerRootPath(rootPath);
      setLocalBrowsePath(rootPath);
      return;
    }
    const fetchServerPath = async () => {
      try {
        const result = await window.server?.files?.getServerPath(agentId);
        if (result?.success && result.path) {
          setServerRootPath(result.path);
        }
      } catch (err) {
        console.warn('Failed to get server path:', err);
      }
    };
    fetchServerPath();
  }, [agentId, rootPath]);

  // Load files - either from server (server API) or local filesystem
  const loadFiles = useCallback(async () => {
    console.log('[WorkerFilesPanel] loadFiles called', { agentId, currentPath, isLocalMode, localBrowsePath });
    setLoading(true);
    setError(null);
    try {
      let result;
      if (isLocalMode) {
        // Local filesystem browsing
        console.log('[WorkerFilesPanel] Loading local dir:', localBrowsePath);
        result = await window.server?.files?.listDir(localBrowsePath!);
      } else {
        // Server browsing via server API
        console.log('[WorkerFilesPanel] Loading server files:', agentId, currentPath);
        result = await window.server?.files?.listFiles(agentId, currentPath || undefined);
      }

      console.log('[WorkerFilesPanel] loadFiles result:', result);
      if (result?.success) {
        setFiles(result.files || []);
      } else {
        setError(result?.error || 'Failed to load files');
        setFiles([]);
      }
    } catch (err) {
      console.error('[WorkerFilesPanel] loadFiles error:', err);
      setError(String(err));
      setFiles([]);
    } finally {
      setLoading(false);
    }
  }, [agentId, currentPath, isLocalMode, localBrowsePath]);

  // Track pending file to highlight after navigation + file load
  const pendingHighlightRef = useRef<string | null>(null);

  // Navigate to browsePath when it changes
  useEffect(() => {
    if (browsePath) {
      setLocalBrowsePath(browsePath);
      setCurrentPath('');
      setSelectedFiles(new Set());
      setPreviewFile(null);
      setFileContent(null);
      setEditedContent(null);
      // Store the highlight filename to apply after files load
      pendingHighlightRef.current = highlightFile || null;
      // Reset browsePath so the same path can be navigated to again
      onBrowsePathConsumed?.();
    }
  }, [browsePath, highlightFile, onBrowsePathConsumed]);

  // Reload when path changes
  useEffect(() => {
    loadFiles();
  }, [loadFiles]);

  // After files load, apply pending highlight (pre-select and scroll to the file)
  useEffect(() => {
    if (!loading && files.length > 0 && pendingHighlightRef.current) {
      const targetName = pendingHighlightRef.current;
      pendingHighlightRef.current = null;
      const match = files.find(f => f.name === targetName);
      if (match) {
        setSelectedFiles(new Set([match.path]));
        setLastSelectedFile(match.path);
        // Scroll the file into view
        requestAnimationFrame(() => {
          fileRowRefs.current.get(match.path)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        });
      }
    }
  }, [loading, files]);

  // Restore file content when mounting with a saved previewFile
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current || !previewFile || !savedState?.previewFile || loading || fileContent !== null || previewMedia !== null) return;
    restoredRef.current = true;
    // Load the previously-open file's content (image or text)
    (async () => {
      setLoadingContent(true);
      try {
        const fileName = previewFile.split(/[/\\]/).pop() || '';
        const mediaKind = mediaKindOf(fileName);
        if (mediaKind) {
          const result = isLocalMode
            ? await window.server?.files?.readFileRaw(previewFile)
            : await window.server?.files?.readAgentFileRaw(agentId, previewFile);
          if (result?.success && result.blob) {
            setPreviewMedia({ url: URL.createObjectURL(result.blob), kind: mediaKind });
          } else {
            setPreviewFile(null);
          }
        } else {
          const result = isLocalMode
            ? await window.server?.files?.readFile(previewFile)
            : await window.server?.files?.readAgentFile(agentId, previewFile);
          if (result?.success && result.content !== undefined) {
            setFileContent(result.content);
            setEditedContent(result.content);
          } else {
            // File no longer exists or unreadable — clear preview
            setPreviewFile(null);
          }
        }
      } catch {
        setPreviewFile(null);
      } finally {
        setLoadingContent(false);
      }
    })();
  }, [loading]); // eslint-disable-line react-hooks/exhaustive-deps

  // Update path input when navigation state changes
  useEffect(() => {
    if (isLocalMode) {
      setPathInput(localBrowsePath || '');
    } else {
      // Show server root + current path for context
      const displayPath = serverRootPath
        ? joinPath(serverRootPath, currentPath)
        : currentPath || '(server root)';
      setPathInput(displayPath);
    }
  }, [isLocalMode, localBrowsePath, currentPath, serverRootPath]);

  const closePreview = useCallback(() => {
    setPreviewFile(null);
    setFileContent(null);
    setEditedContent(null);
  }, []);

  // On mobile the editor is stacked over the list, so navigating must close it
  // to reveal the destination. On desktop (split view) the explorer navigates
  // in the sidebar while the open file stays put.
  const closePreviewIfStacked = useCallback(() => {
    if (isMobile) closePreview();
  }, [isMobile, closePreview]);

  const handleRefresh = useCallback(() => {
    loadFiles();
    setSelectedFiles(new Set());
    closePreviewIfStacked();
  }, [loadFiles, closePreviewIfStacked]);

  const handleOpenInExplorer = useCallback(async () => {
    try {
      if (isLocalMode) {
        await window.server?.files?.openInExplorer(localBrowsePath!);
      } else {
        await window.server?.files?.openAgentFiles(agentId);
      }
    } catch (err) {
      console.error('Failed to open in explorer:', err);
    }
  }, [agentId, isLocalMode, localBrowsePath]);

  // A file opened by typing its location — opened once the panel is in local
  // mode, where `openFile` reads absolute paths (see the effect below).
  const [pendingOpenFile, setPendingOpenFile] = useState<WorkerFile | null>(null);

  // Where this person goes most, kept per user on the workspace server and
  // offered under the path bar.
  const { locations: recentLocations, remember: rememberLocation, forget: forgetLocation } = useRecentFileLocations();

  // Go to a typed (or picked) location. An absolute location switches to
  // local browsing: a directory is listed; a file opens, revealed in its folder.
  const goToLocation = useCallback(async (location: string) => {
    const trimmed = location.trim();

    if (!trimmed) {
      // Empty input - return to server root (or rootPath if no agentId)
      setLocalBrowsePath(agentId ? null : (rootPath || projectBaseDir));
      setCurrentPath('');
      setSelectedFiles(new Set());
      closePreviewIfStacked();
      return;
    }

    // Can't manually type server-relative paths
    if (!isLocalAbsolutePath(trimmed)) return;

    const stat = await window.server?.files?.statPath?.(trimmed);
    const filePath = normalizePath(trimmed).replace(/\/+$/, '');
    const parentDir = getParentPath(filePath);
    if (stat?.success && stat.isDirectory === false && parentDir !== null) {
      const name = filePath.split('/').pop()!;
      const file: WorkerFile = { name, path: filePath, isDirectory: false, size: stat.size };
      setCurrentPath('');
      setPathInput(parentDir);
      if (isLocalMode && parentDir === localBrowsePath?.replace(/\/+$/, '')) {
        // Already listing its folder — select it in place.
        setSelectedFiles(new Set([filePath]));
        setLastSelectedFile(filePath);
        fileRowRefs.current.get(filePath)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      } else {
        setSelectedFiles(new Set());
        pendingHighlightRef.current = name;
        setLocalBrowsePath(parentDir);
      }
      setPendingOpenFile(file);
      return;
    }

    // A directory — or a path that doesn't exist, which the listing reports.
    if (stat?.success && stat.isDirectory) rememberLocation({ path: filePath || '/', isDirectory: true });
    setLocalBrowsePath(trimmed);
    setCurrentPath('');
    setSelectedFiles(new Set());
    closePreviewIfStacked();
  }, [agentId, rootPath, projectBaseDir, isLocalMode, localBrowsePath, closePreviewIfStacked, rememberLocation]);

  const handlePathSubmit = useCallback((e?: React.FormEvent) => {
    e?.preventDefault();
    void goToLocation(pathInput);
  }, [goToLocation, pathInput]);

  const pickRecentLocation = useCallback((path: string) => {
    setPathInput(path);
    void goToLocation(path);
  }, [goToLocation]);

  // Navigate into a directory
  const handleDirNavigate = useCallback((dir: WorkerFile) => {
    if (isLocalMode) {
      // In local mode, dir.path is the full absolute path
      setLocalBrowsePath(dir.path);
    } else {
      // In server mode, dir.path is relative to server
      setCurrentPath(dir.path);
    }
    setSelectedFiles(new Set());
    closePreviewIfStacked();
  }, [isLocalMode, closePreviewIfStacked]);

  // Open a file in the content pane (text editor or image preview).
  const openFile = useCallback(async (file: WorkerFile) => {
    setPreviewFile(file.path);
    setLoadingContent(true);
    setFileContent(null);
    setEditedContent(null);
    // Clearing this triggers the cleanup effect which revokes any prior URL.
    setPreviewMedia(null);
    let opened = false;

    try {
      const mediaKind = mediaKindOf(file.name);
      if (mediaKind) {
        // Fetch raw bytes with proper Content-Type so a media element can play them.
        const result = isLocalMode
          ? await window.server?.files?.readFileRaw(file.path)
          : await window.server?.files?.readAgentFileRaw(agentId, file.path);
        if (result?.success && result.blob) {
          setPreviewMedia({ url: URL.createObjectURL(result.blob), kind: mediaKind });
          opened = true;
        } else {
          setFileContent(`Error: ${result?.error || `Failed to load ${mediaKind}`}`);
        }
      } else {
        const result = isLocalMode
          ? await window.server?.files?.readFile(file.path)
          : await window.server?.files?.readAgentFile(agentId, file.path);
        if (result?.success && result.content !== undefined) {
          setFileContent(result.content);
          setEditedContent(result.content);
          opened = true;
        } else {
          setFileContent(`Error: ${result?.error || 'Failed to read file'}`);
        }
      }
    } catch (err) {
      setFileContent(`Error: ${String(err)}`);
    } finally {
      setLoadingContent(false);
    }
    // Remember files that actually opened, by the location the path bar takes.
    // An agent-relative path is only typeable once the server root is known.
    const location = isLocalMode ? file.path : serverRootPath ? joinPath(serverRootPath, file.path) : null;
    if (opened && location) rememberLocation({ path: location, isDirectory: false });
  }, [agentId, isLocalMode, serverRootPath, rememberLocation]);

  useEffect(() => {
    if (!pendingOpenFile || !isLocalMode) return;
    setPendingOpenFile(null);
    openFile(pendingOpenFile);
  }, [pendingOpenFile, isLocalMode, openFile]);

  // A file asked for from elsewhere opens exactly as if its location had been
  // typed into the path bar — revealed in its folder, then opened — and, when
  // the request names a line, the editor goes there once the file has loaded.
  const [pendingLine, setPendingLine] = useState<{ path: string; line: number } | null>(null);
  const goToLocationRef = useRef(goToLocation);
  goToLocationRef.current = goToLocation;
  useEffect(() => {
    if (!openRequest) return;
    onOpenRequestHandled?.(openRequest);
    const path = normalizePath(openRequest.path).replace(/\/+$/, '');
    setPendingLine(openRequest.line ? { path, line: openRequest.line } : null);
    void goToLocationRef.current(path);
  }, [openRequest, onOpenRequestHandled]);

  useEffect(() => {
    if (!pendingLine || pendingLine.path !== previewFile || loadingContent || editedContent === null) return;
    const editor = editorRef.current;
    if (!editor) return;
    editor.revealLine(pendingLine.line);
    setPendingLine(null);
  }, [pendingLine, previewFile, loadingContent, editedContent, editorReady]);

  // Handle file click for selection. A plain click on a file also opens it
  // (explorer-style); modifier clicks stay pure selection so multi-select
  // for download/delete keeps working.
  const handleFileClick = useCallback((e: React.MouseEvent, file: WorkerFile) => {
    if (e.shiftKey) e.preventDefault();

    if (e.ctrlKey || e.metaKey) {
      setSelectedFiles(prev => {
        const newSet = new Set(prev);
        if (newSet.has(file.path)) {
          newSet.delete(file.path);
        } else {
          newSet.add(file.path);
        }
        return newSet;
      });
      setLastSelectedFile(file.path);
    } else if (e.shiftKey && lastSelectedFile) {
      const lastIndex = sortedFiles.findIndex(f => f.path === lastSelectedFile);
      const currentIndex = sortedFiles.findIndex(f => f.path === file.path);
      if (lastIndex !== -1 && currentIndex !== -1) {
        const start = Math.min(lastIndex, currentIndex);
        const end = Math.max(lastIndex, currentIndex);
        const rangeFiles = sortedFiles.slice(start, end + 1).map(f => f.path);
        setSelectedFiles(prev => {
          const newSet = new Set(prev);
          rangeFiles.forEach(p => newSet.add(p));
          return newSet;
        });
      }
    } else {
      setSelectedFiles(new Set([file.path]));
      setLastSelectedFile(file.path);
      if (!file.isDirectory) openFile(file);
    }
  }, [lastSelectedFile, sortedFiles, openFile]);

  // Handle file double-click - open file or navigate directory
  const handleFileDoubleClick = useCallback((file: WorkerFile) => {
    if (file.isDirectory) {
      handleDirNavigate(file);
    } else {
      openFile(file);
    }
  }, [handleDirNavigate, openFile]);

  // Navigate up one directory
  const handleNavigateUp = useCallback(() => {
    setSelectedFiles(new Set());
    closePreviewIfStacked();

    if (isLocalMode) {
      const parentPath = getParentPath(localBrowsePath!);
      if (parentPath !== null) {
        setLocalBrowsePath(parentPath);
      }
      // If null, we're at root - do nothing (can't go higher)
    } else {
      // Navigate up in server
      if (currentPath) {
        const parent = getParentPath(currentPath);
        setCurrentPath(parent || '');
      } else if (serverRootPath) {
        // At server root - switch to local mode and navigate to parent of server
        const parentOfServer = getParentPath(serverRootPath);
        if (parentOfServer !== null) {
          setLocalBrowsePath(parentOfServer);
        }
      }
    }
  }, [isLocalMode, localBrowsePath, currentPath, serverRootPath, closePreviewIfStacked]);

  // Go to configured home directory (rootPath or the server's project folder)
  const handleGoHome = useCallback(() => {
    setLocalBrowsePath(rootPath || projectBaseDir);
    setCurrentPath('');
    setSelectedFiles(new Set());
    closePreviewIfStacked();
  }, [rootPath, projectBaseDir, closePreviewIfStacked]);

  // Go to agent's root directory
  const handleGoAgentHome = useCallback(() => {
    setLocalBrowsePath(rootPath || null);
    setCurrentPath('');
    setSelectedFiles(new Set());
    closePreviewIfStacked();
  }, [rootPath, closePreviewIfStacked]);

  const handleContextMenu = useCallback((e: React.MouseEvent, file: WorkerFile | null = null) => {
    e.preventDefault();
    e.stopPropagation();

    if (file && !selectedFiles.has(file.path)) {
      setSelectedFiles(new Set([file.path]));
      setLastSelectedFile(file.path);
    }

    // Estimate menu height: ~40px per item, file items (download+copy location+rename+delete+separator) + always items (new file+new folder)
    const menuItemCount = file ? 7 : 2;
    const estimatedMenuHeight = menuItemCount * 40;
    const viewportHeight = window.innerHeight;

    // If menu would go below viewport, position it above the click point
    const y = (e.clientY + estimatedMenuHeight > viewportHeight)
      ? Math.max(0, e.clientY - estimatedMenuHeight)
      : e.clientY;

    // Also handle horizontal overflow
    const estimatedMenuWidth = 180;
    const viewportWidth = window.innerWidth;
    const x = (e.clientX + estimatedMenuWidth > viewportWidth)
      ? Math.max(0, e.clientX - estimatedMenuWidth)
      : e.clientX;

    setContextMenu({
      visible: true,
      x,
      y,
      file,
    });
  }, [selectedFiles]);

  const closeContextMenu = useCallback(() => {
    if (copyStatusTimer.current !== null) {
      window.clearTimeout(copyStatusTimer.current);
      copyStatusTimer.current = null;
    }
    setCopyStatus('idle');
    setContextMenu({ visible: false, x: 0, y: 0, file: null });
  }, []);

  useEffect(() => () => {
    if (copyStatusTimer.current !== null) window.clearTimeout(copyStatusTimer.current);
  }, []);

  // Absolute on-disk location of a file, matching what the path bar displays.
  // In local mode the API already returns full paths; in agent mode `path` is
  // relative to the agent's server root, so prefix it once that root is known.
  const absoluteLocation = useCallback((file: WorkerFile): string => {
    if (isLocalMode) return file.path;
    return serverRootPath ? joinPath(serverRootPath, file.path) : file.path;
  }, [isLocalMode, serverRootPath]);

  // Copy the full location(s) of the selection to the clipboard, one per line
  // and in the order they appear in the list. A refresh can drop the selection
  // out of the list while the menu is open, so fall back to the clicked row.
  const handleCopyLocation = useCallback(async () => {
    const selected = sortedFiles.filter(f => selectedFiles.has(f.path));
    const targets = selected.length > 0 ? selected : (contextMenu.file ? [contextMenu.file] : []);
    if (targets.length === 0) return;

    const ok = await copyTextToClipboard(targets.map(absoluteLocation).join('\n'));
    setCopyStatus(ok ? 'copied' : 'error');
    if (copyStatusTimer.current !== null) window.clearTimeout(copyStatusTimer.current);
    copyStatusTimer.current = window.setTimeout(closeContextMenu, 1200);
  }, [sortedFiles, selectedFiles, contextMenu.file, absoluteLocation, closeContextMenu]);

  // Handle delete - uses server API for server, local API for local
  const handleDelete = useCallback(async (filesToDelete?: WorkerFile[]) => {
    closeContextMenu();

    const targetFiles = filesToDelete || Array.from(selectedFiles).map(path =>
      files.find(f => f.path === path)
    ).filter((f): f is WorkerFile => f !== undefined);

    if (targetFiles.length === 0) return;

    const confirmMsg = targetFiles.length === 1
      ? (targetFiles[0].isDirectory
        ? `Are you sure you want to delete the folder "${targetFiles[0].name}" and all its contents?`
        : `Are you sure you want to delete "${targetFiles[0].name}"?`)
      : `Are you sure you want to delete ${targetFiles.length} items?`;

    if (!window.confirm(confirmMsg)) return;

    try {
      const errors: string[] = [];
      for (const file of targetFiles) {
        const result = isLocalMode
          ? await window.server?.files?.deleteFile(file.path)
          : await window.server?.files?.deleteAgentFile(agentId, file.path);
        if (result && !result.success) {
          errors.push(`${file.name}: ${result.error || 'Unknown error'}`);
        }
      }

      if (errors.length > 0) {
        setError(`Failed to delete: ${errors.join(', ')}`);
      }

      loadFiles();
      setSelectedFiles(new Set());
      if (targetFiles.some(f => f.path === previewFile)) {
        setPreviewFile(null);
        setFileContent(null);
        setEditedContent(null);
      }
    } catch (err) {
      setError(String(err));
    }
  }, [closeContextMenu, selectedFiles, files, loadFiles, previewFile, isLocalMode, agentId]);

  // Handle download - single file or zip for multiple
  const handleDownload = useCallback(async (filesToDownload?: WorkerFile[]) => {
    closeContextMenu();

    const targetFiles = filesToDownload || Array.from(selectedFiles).map(p =>
      files.find(f => f.path === p)
    ).filter((f): f is WorkerFile => f !== undefined);

    if (targetFiles.length === 0) return;

    setIsDownloading(true);
    try {
      let blob: Blob | undefined;
      let fileName: string;

      if (targetFiles.length === 1 && !targetFiles[0].isDirectory) {
        // Single file download
        const result = isLocalMode
          ? await window.server?.files?.downloadFile(targetFiles[0].path)
          : await window.server?.files?.downloadAgentFile(agentId, targetFiles[0].path);
        if (!result?.success || !result.blob) {
          setError(result?.error || 'Download failed');
          return;
        }
        blob = result.blob;
        fileName = result.fileName || targetFiles[0].name;
      } else {
        // Multiple files or directory - zip download
        const paths = targetFiles.map(f => f.path);
        const result = isLocalMode
          ? await window.server?.files?.downloadFilesZip(paths)
          : await window.server?.files?.downloadAgentFilesZip(agentId, paths);
        if (!result?.success || !result.blob) {
          setError(result?.error || 'Download failed');
          return;
        }
        blob = result.blob;
        fileName = targetFiles.length === 1 ? `${targetFiles[0].name}.zip` : 'files.zip';
      }

      // Trigger browser download
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(String(err));
    } finally {
      setIsDownloading(false);
    }
  }, [closeContextMenu, selectedFiles, files, isLocalMode, agentId]);

  const handleRename = useCallback((file: WorkerFile) => {
    closeContextMenu();
    setRenameDialog({ visible: true, file, newName: file.name });
  }, [closeContextMenu]);

  // Submit rename - uses server API for server
  const submitRename = useCallback(async () => {
    if (!renameDialog.file || !renameDialog.newName.trim()) return;

    const oldPath = renameDialog.file.path;
    const newName = renameDialog.newName.trim();

    try {
      let result;
      if (isLocalMode) {
        // Local mode: construct full path
        const parentDir = getParentPath(oldPath);
        const newPath = parentDir ? `${parentDir}/${newName}` : newName;
        result = await window.server?.files?.renameFile(oldPath, newPath);
      } else {
        // Server mode: construct relative path with forward slashes
        const parentDir = getParentPath(oldPath);
        const newPath = parentDir ? joinPath(parentDir, newName) : newName;
        result = await window.server?.files?.renameAgentFile(agentId, oldPath, newPath);
      }

      if (result?.success) {
        setRenameDialog({ visible: false, file: null, newName: '' });
        loadFiles();
        if (selectedFiles.has(oldPath)) {
          setSelectedFiles(new Set());
        }
        if (previewFile === oldPath) {
          setPreviewFile(null);
          setFileContent(null);
          setEditedContent(null);
        }
      } else {
        setError(result?.error || 'Failed to rename');
      }
    } catch (err) {
      setError(String(err));
    }
  }, [renameDialog, loadFiles, selectedFiles, previewFile, isLocalMode, agentId]);

  const handleNewFolder = useCallback(() => {
    closeContextMenu();
    setNewFolderDialog({ visible: true, name: '' });
  }, [closeContextMenu]);

  // Submit new folder - uses server API for server
  const submitNewFolder = useCallback(async () => {
    if (!newFolderDialog.name.trim()) return;

    const folderName = newFolderDialog.name.trim();

    try {
      let result;
      if (isLocalMode) {
        const newPath = joinPath(localBrowsePath!, folderName);
        result = await window.server?.files?.createFolder(newPath);
      } else {
        const newPath = joinPath(currentPath, folderName);
        result = await window.server?.files?.createAgentFolder(agentId, newPath);
      }

      if (result?.success) {
        setNewFolderDialog({ visible: false, name: '' });
        loadFiles();
      } else {
        setError(result?.error || 'Failed to create folder');
      }
    } catch (err) {
      setError(String(err));
    }
  }, [newFolderDialog, loadFiles, isLocalMode, localBrowsePath, currentPath, agentId]);

  const handleNewFile = useCallback(() => {
    closeContextMenu();
    setNewFileDialog({ visible: true, name: '' });
  }, [closeContextMenu]);

  // Submit new file - uses server API for server
  const submitNewFile = useCallback(async () => {
    if (!newFileDialog.name.trim()) return;

    const fileName = newFileDialog.name.trim();

    try {
      let result;
      let newPath: string;
      if (isLocalMode) {
        newPath = joinPath(localBrowsePath!, fileName);
        result = await window.server?.files?.writeFile(newPath, '');
      } else {
        newPath = joinPath(currentPath, fileName);
        result = await window.server?.files?.writeAgentFile(agentId, newPath, '');
      }

      if (result?.success) {
        setNewFileDialog({ visible: false, name: '' });
        loadFiles();
        setSelectedFiles(new Set([newPath]));
      } else {
        setError(result?.error || 'Failed to create file');
      }
    } catch (err) {
      setError(String(err));
    }
  }, [newFileDialog, loadFiles, isLocalMode, localBrowsePath, currentPath, agentId]);

  // Close context menu when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        closeContextMenu();
      }
    };
    if (contextMenu.visible) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [contextMenu.visible, closeContextMenu]);

  const handleBackFromPreview = closePreview;

  // Save file - uses server API for server
  const handleSaveFile = useCallback(async () => {
    if (!previewFile || editedContent === null || !isModified) return;

    setIsSaving(true);
    try {
      let result;
      if (isLocalMode) {
        result = await window.server?.files?.writeFile(previewFile, editedContent);
      } else {
        result = await window.server?.files?.writeAgentFile(agentId, previewFile, editedContent);
      }

      if (result?.success) {
        setFileContent(editedContent);
        loadFiles();
      } else {
        setError(result?.error || 'Failed to save file');
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setIsSaving(false);
    }
  }, [previewFile, editedContent, isModified, loadFiles, isLocalMode, agentId]);

  // Shared upload logic for both input and drag-and-drop. Each upload carries
  // a path relative to the current directory so dropped folders keep their
  // structure (the server's write endpoints create parent directories).
  const uploadFiles = useCallback(async (uploads: DroppedUpload[]) => {
    if (uploads.length === 0) return;

    setIsUploading(true);
    setError(null);

    try {
      for (const { file, relativePath } of uploads) {
        const arrayBuffer = await file.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);

        // Detect binary: check first 8KB for null bytes
        const checkLen = Math.min(bytes.length, 8192);
        let isBinary = false;
        for (let i = 0; i < checkLen; i++) {
          if (bytes[i] === 0) {
            isBinary = true;
            break;
          }
        }

        let content: string;
        let encoding: string | undefined;

        if (isBinary) {
          // Base64 encode binary files
          let binary = '';
          for (let i = 0; i < bytes.length; i++) {
            binary += String.fromCharCode(bytes[i]);
          }
          content = btoa(binary);
          encoding = 'base64';
        } else {
          content = new TextDecoder('utf-8').decode(bytes);
        }

        const result = isLocalMode
          ? await window.server?.files?.writeFile(joinPath(localBrowsePath!, relativePath), content, encoding)
          : await window.server?.files?.writeAgentFile(agentId, joinPath(currentPath, relativePath), content, encoding);
        if (result && !result.success) {
          throw new Error(`Failed to upload ${relativePath}: ${result.error ?? 'unknown error'}`);
        }
      }

      loadFiles();
    } catch (err) {
      setError(String(err));
    } finally {
      setIsUploading(false);
    }
  }, [isLocalMode, localBrowsePath, currentPath, agentId, loadFiles]);

  // Handle file upload from <input type="file">. webkitRelativePath is set
  // when the input has the webkitdirectory attribute (folder picker).
  const handleUpload = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    await uploadFiles(Array.from(fileList).map((file) => ({
      file,
      relativePath: file.webkitRelativePath || file.name,
    })));
    // Reset the input so the same file can be re-uploaded
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [uploadFiles]);

  // Drag-and-drop handlers
  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current++;
    if (e.dataTransfer.types.includes('Files')) {
      setIsDragging(true);
    }
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current--;
    if (dragCounterRef.current === 0) {
      setIsDragging(false);
    }
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDragging(false);
    // collectDroppedFiles must run synchronously here (the item list is gone
    // once this handler yields); it expands dropped folders recursively.
    collectDroppedFiles(e.dataTransfer)
      .then((uploads) => uploadFiles(uploads))
      .catch((err) => setError(String(err)));
  }, [uploadFiles]);

  // Selection handlers for rectangle selection
  const handleSelectionStart = useCallback((e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('[data-file-row]')) return;

    const container = fileListRef.current;
    if (!container) return;

    const rect = container.getBoundingClientRect();
    const startX = e.clientX - rect.left + container.scrollLeft;
    const startY = e.clientY - rect.top + container.scrollTop;

    setSelectionBox({ startX, startY, currentX: startX, currentY: startY });
    setIsSelecting(true);

    if (!e.ctrlKey && !e.metaKey) {
      setSelectedFiles(new Set());
    }
  }, []);

  const handleSelectionMove = useCallback((e: React.MouseEvent) => {
    if (!isSelecting || !selectionBox) return;

    const container = fileListRef.current;
    if (!container) return;

    const rect = container.getBoundingClientRect();
    const currentX = e.clientX - rect.left + container.scrollLeft;
    const currentY = e.clientY - rect.top + container.scrollTop;

    setSelectionBox(prev => prev ? { ...prev, currentX, currentY } : null);

    const minX = Math.min(selectionBox.startX, currentX);
    const maxX = Math.max(selectionBox.startX, currentX);
    const minY = Math.min(selectionBox.startY, currentY);
    const maxY = Math.max(selectionBox.startY, currentY);

    const newSelection = new Set<string>();
    fileRowRefs.current.forEach((element, path) => {
      const rowRect = element.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();

      const rowTop = rowRect.top - containerRect.top + container.scrollTop;
      const rowBottom = rowRect.bottom - containerRect.top + container.scrollTop;
      const rowLeft = rowRect.left - containerRect.left + container.scrollLeft;
      const rowRight = rowRect.right - containerRect.left + container.scrollLeft;

      if (rowRight >= minX && rowLeft <= maxX && rowBottom >= minY && rowTop <= maxY) {
        newSelection.add(path);
      }
    });

    setSelectedFiles(newSelection);
  }, [isSelecting, selectionBox]);

  const handleSelectionEnd = useCallback(() => {
    if (selectionBox && (Math.abs(selectionBox.currentX - selectionBox.startX) > 5 || Math.abs(selectionBox.currentY - selectionBox.startY) > 5)) {
      justFinishedSelecting.current = true;
      setTimeout(() => {
        justFinishedSelecting.current = false;
      }, 0);
    }
    setIsSelecting(false);
    setSelectionBox(null);
  }, [selectionBox]);

  useEffect(() => {
    if (isSelecting) {
      const handleMouseUp = () => handleSelectionEnd();
      document.addEventListener('mouseup', handleMouseUp);
      return () => document.removeEventListener('mouseup', handleMouseUp);
    }
  }, [isSelecting, handleSelectionEnd]);

  const handleContainerClick = useCallback((e: React.MouseEvent) => {
    if (justFinishedSelecting.current) return;
    if (e.target === e.currentTarget) {
      setSelectedFiles(new Set());
    }
  }, []);

  const selectionBoxStyle = useMemo(() => {
    if (!selectionBox) return null;
    const { startX, startY, currentX, currentY } = selectionBox;
    return {
      left: Math.min(startX, currentX),
      top: Math.min(startY, currentY),
      width: Math.abs(currentX - startX),
      height: Math.abs(currentY - startY),
    };
  }, [selectionBox]);

  // ── Panes ──────────────────────────────────────────────────────────────
  // The explorer list. In split mode it renders as the narrow left sidebar,
  // so the size/date columns are dropped and only Name remains.
  const fileListPane = (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Table header */}
      <div className="flex items-center gap-2 px-2 lg:px-3 py-1.5 border-b border-slate-700/50 bg-slate-800/30 text-xs text-slate-400 shrink-0">
        <span className="w-3.5" />
        <span className="w-4" />
        <button
          onClick={() => handleSort('name')}
          className="flex-1 flex items-center gap-1 hover:text-slate-100 transition-colors text-left"
        >
          Name {getSortIcon('name')}
        </button>
        {!splitMode && (
          <>
            <button
              onClick={() => handleSort('size')}
              className="hidden lg:flex w-16 items-center justify-end gap-1 hover:text-slate-100 transition-colors"
            >
              Size {getSortIcon('size')}
            </button>
            <button
              onClick={() => handleSort('createdAt')}
              className="hidden lg:flex w-20 items-center justify-end gap-1 hover:text-slate-100 transition-colors"
            >
              Created {getSortIcon('createdAt')}
            </button>
            <button
              onClick={() => handleSort('updatedAt')}
              className="hidden lg:flex w-20 items-center justify-end gap-1 hover:text-slate-100 transition-colors"
            >
              Updated {getSortIcon('updatedAt')}
            </button>
          </>
        )}
      </div>

      {/* File list */}
      <div
        ref={fileListRef}
        data-testid="files-list-scroll"
        className="flex-1 overflow-y-auto relative select-none"
        onMouseDown={handleSelectionStart}
        onMouseMove={handleSelectionMove}
        onClick={handleContainerClick}
        onContextMenu={(e) => {
          if (!(e.target as HTMLElement).closest('[data-file-row]')) {
            handleContextMenu(e, null);
          }
        }}
      >
        {loading ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="w-6 h-6 animate-spin text-slate-500" />
          </div>
        ) : sortedFiles.length === 0 ? (
          <div className="h-full flex items-center justify-center">
            <div className="text-center px-4">
              <FolderOpen className="w-12 h-12 mx-auto mb-3 opacity-20 text-slate-500" />
              <p className="text-sm text-slate-400 mb-1">
                {isLocalMode ? 'Directory is empty' : 'No files yet'}
              </p>
              {!isLocalMode && (
                <p className="text-xs text-slate-600">
                  The agent will create files here as it works on tasks.
                </p>
              )}
            </div>
          </div>
        ) : (
          <div className="py-1">
            {sortedFiles.map((file) => {
              const FileIcon = file.isDirectory ? FolderOpen : getFileIcon(file.name);
              const isSelected = selectedFiles.has(file.path);
              const isOpen = previewFile === file.path;

              return (
                <div
                  key={file.path}
                  data-file-row
                  data-file-path={file.path}
                  ref={(el) => {
                    if (el) {
                      fileRowRefs.current.set(file.path, el);
                    } else {
                      fileRowRefs.current.delete(file.path);
                    }
                  }}
                  onClick={(e) => handleFileClick(e, file)}
                  onDoubleClick={() => handleFileDoubleClick(file)}
                  onContextMenu={(e) => handleContextMenu(e, file)}
                  className={`w-full flex items-center gap-2 px-2 lg:px-3 py-2 lg:py-1.5 min-h-[44px] lg:min-h-0 text-left transition-colors cursor-pointer ${
                    isSelected
                      ? activeRowClass()
                      : isOpen
                        ? activeRowClass(true)
                        : IDLE_ROW_CLASS
                  }`}
                >
                  {file.isDirectory ? (
                    <span
                      className="cursor-pointer hover:text-slate-100 p-1 -m-1"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDirNavigate(file);
                      }}
                    >
                      <ChevronRight className="w-3.5 h-3.5 text-slate-500 hover:text-slate-100" />
                    </span>
                  ) : (
                    <span className="w-3.5" />
                  )}
                  <FileIcon className={`w-4 h-4 shrink-0 ${
                    file.isDirectory ? 'text-amber-300/80' : 'text-slate-400'
                  }`} />
                  <span className="flex-1 truncate text-sm">{file.name}</span>
                  {!splitMode && (
                    <>
                      <span className="hidden lg:inline text-xs text-slate-500 shrink-0 w-16 text-right">
                        {file.isDirectory ? '—' : formatSize(file.size)}
                      </span>
                      <span className="hidden lg:inline text-xs text-slate-500 shrink-0 w-20 text-right">
                        {formatRelativeTime(file.createdAt)}
                      </span>
                      <span className="hidden lg:inline text-xs text-slate-500 shrink-0 w-20 text-right">
                        {formatRelativeTime(file.updatedAt)}
                      </span>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Selection box */}
        {selectionBox && selectionBoxStyle && (
          <div
            className="pointer-events-none absolute rounded-sm border border-blue-300/70 bg-blue-300/10"
            style={{
              left: selectionBoxStyle.left,
              top: selectionBoxStyle.top,
              width: selectionBoxStyle.width,
              height: selectionBoxStyle.height,
            }}
          />
        )}
      </div>
    </div>
  );

  // The open file (editor / image preview). On mobile it stacks over the list
  // with a Back control; in split mode the explorer stays visible so Back is
  // dropped and only Close remains.
  // The text editor (vs. media preview / error <pre>) is what's on screen when a
  // file's editable content has loaded — gate the editor toolbar on that.
  const showingEditor = !loadingContent && previewMedia === null && editedContent !== null;
  const filePreviewPane = previewFile ? (
    <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-slate-700/50 bg-slate-800/30">
        {!splitMode && (
          <button
            onClick={handleBackFromPreview}
            className="p-1 text-slate-400 hover:text-slate-100 hover:bg-slate-700 rounded transition-colors"
            title="Back to files"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
        )}
        <FileText className="w-4 h-4 text-slate-400" />
        <span className="flex-1 text-sm text-slate-300 truncate">
          {previewFile.split(/[/\\]/).pop()}
          {isModified && <span className="text-amber-300 ml-1" aria-label="Unsaved">•</span>}
        </span>
        {showingEditor && (
          <div className="flex items-center gap-0.5">
            <button
              onClick={() => editorRef.current?.openSearch()}
              className="p-1 text-slate-400 hover:text-slate-100 hover:bg-slate-700 rounded transition-colors"
              title="Find & replace (Ctrl+F)"
            >
              <Search className="w-4 h-4" />
            </button>
            <button
              onClick={() => editorRef.current?.gotoLine()}
              className="p-1 text-slate-400 hover:text-slate-100 hover:bg-slate-700 rounded transition-colors"
              title="Go to line (Ctrl+Alt+G)"
            >
              <ListOrdered className="w-4 h-4" />
            </button>
            <button
              onClick={toggleWordWrap}
              aria-pressed={wordWrap}
              className={`p-1 rounded transition-colors ${
                wordWrap
                  ? 'bg-slate-700/60 text-blue-300 hover:bg-slate-700'
                  : 'text-slate-400 hover:text-slate-100 hover:bg-slate-700'
              }`}
              title={wordWrap ? 'Word wrap: on' : 'Word wrap: off'}
            >
              <WrapText className="w-4 h-4" />
            </button>
          </div>
        )}
        {isModified && (
          <EditorButton primary busy={isSaving} onClick={handleSaveFile} disabled={isSaving} title="Save file (Ctrl+S)">
            {!isSaving && <Save className="h-3.5 w-3.5" />}
            Save
          </EditorButton>
        )}
        <button
          onClick={handleBackFromPreview}
          className="p-1 text-slate-400 hover:text-slate-100 hover:bg-slate-700 rounded transition-colors"
          title="Close"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 overflow-hidden flex flex-col">
        {loadingContent ? (
          <div className="flex items-center justify-center h-full">
            <Loader2 className="w-6 h-6 animate-spin text-slate-500" />
          </div>
        ) : previewMedia ? (
          <div className="flex-1 overflow-auto flex items-center justify-center p-4 bg-slate-950/40">
            {previewMedia.kind === 'image' ? (
              <img
                src={previewMedia.url}
                alt={previewFile.split(/[/\\]/).pop()}
                className="max-w-full max-h-full object-contain"
              />
            ) : previewMedia.kind === 'video' ? (
              <video src={previewMedia.url} controls className="max-w-full max-h-full" />
            ) : (
              <audio src={previewMedia.url} controls className="w-full max-w-md" />
            )}
          </div>
        ) : editedContent !== null ? (
          <LazyCodeEditor
            ref={attachEditor}
            value={editedContent}
            onChange={setEditedContent}
            filename={previewFile}
            onSave={handleSaveFile}
            wrap={wordWrap}
            className="flex-1 min-h-0 overflow-hidden"
          />
        ) : fileContent !== null ? (
          <pre className="flex-1 overflow-auto p-2 lg:p-4 text-xs text-rose-300 font-mono whitespace-pre-wrap">
            {fileContent}
          </pre>
        ) : (
          <p className="text-sm text-slate-500 p-4">Select a file to view its contents</p>
        )}
      </div>
    </div>
  ) : null;

  return (
    <div
      className="h-full flex flex-col bg-slate-900 relative"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragging && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-slate-900/80 backdrop-blur-sm">
          <div className="rounded-xl border-2 border-dashed border-blue-300/70 px-10 py-8 text-center">
            <Upload className="mx-auto mb-3 h-8 w-8 text-blue-300" />
            <p className="text-sm font-medium text-slate-100">Drop to upload</p>
          </div>
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleUpload}
      />
      {/* Header — only when no parent chrome (tab/header) already labels this
          panel. The Files tab passes hideHeader and supplies its own tab
          title, so the internal "Files" header would be redundant there. */}
      {!hideHeader && (
        <div className="flex items-center gap-2 px-3 py-2 border-b border-slate-700 bg-slate-800/50">
          <FolderOpen className="w-4 h-4 text-amber-300/80" />
          <span className="text-sm font-medium text-slate-100">
            Files
          </span>
        </div>
      )}

      {/* Path bar — also hosts the file actions (upload / download / delete) so
          they survive even when the header above is suppressed. */}
      <form onSubmit={handlePathSubmit} className="flex items-center gap-1 px-2 lg:px-3 py-1.5 border-b border-slate-700/50 bg-slate-800/30">
        <button
          type="button"
          onClick={handleGoHome}
          className="p-2 lg:p-1 text-slate-400 hover:text-slate-100 hover:bg-slate-700 rounded transition-colors shrink-0"
          title="Go to home directory"
        >
          <Home className="w-4 h-4 lg:w-3.5 lg:h-3.5" />
        </button>
        <button
          type="button"
          onClick={handleNavigateUp}
          className="p-2 lg:p-1 text-slate-400 hover:text-slate-100 hover:bg-slate-700 rounded transition-colors shrink-0"
          title="Go up"
        >
          <ArrowUp className="w-4 h-4 lg:w-3.5 lg:h-3.5" />
        </button>
        <PathBarInput
          value={pathInput}
          onChange={setPathInput}
          recents={recentLocations}
          onPick={pickRecentLocation}
          onForget={forgetLocation}
          placeholder="Path to browse…"
          className="flex-1 bg-transparent text-slate-300 text-xs px-1 py-1 lg:py-0.5 rounded border border-transparent hover:border-slate-600 focus:border-blue-300 focus:bg-slate-900 focus:outline-none transition-colors"
        />
        {selectedFiles.size > 0 && (
          <span className="text-xs text-slate-400 shrink-0 mr-1">
            {selectedFiles.size} selected
          </span>
        )}
        {selectedFiles.size > 0 && (
          <button
            type="button"
            onClick={() => handleDownload()}
            disabled={isDownloading}
            className="p-2 lg:p-1 text-blue-300 hover:text-blue-200 hover:bg-slate-700 rounded transition-colors shrink-0"
            title={`Download ${selectedFiles.size} selected item(s)`}
          >
            {isDownloading ? <Loader2 className="w-4 h-4 lg:w-3.5 lg:h-3.5 animate-spin" /> : <Download className="w-4 h-4 lg:w-3.5 lg:h-3.5" />}
          </button>
        )}
        {selectedFiles.size > 0 && (
          <button
            type="button"
            onClick={() => handleDelete()}
            className="p-2 lg:p-1 text-rose-300 hover:text-rose-200 hover:bg-slate-700 rounded transition-colors shrink-0"
            title={`Delete ${selectedFiles.size} selected item(s)`}
          >
            <Trash2 className="w-4 h-4 lg:w-3.5 lg:h-3.5" />
          </button>
        )}
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={isUploading}
          className="p-2 lg:p-1 text-slate-400 hover:text-slate-100 hover:bg-slate-700 rounded transition-colors shrink-0"
          title="Upload files"
        >
          {isUploading ? <Loader2 className="w-4 h-4 lg:w-3.5 lg:h-3.5 animate-spin" /> : <Upload className="w-4 h-4 lg:w-3.5 lg:h-3.5" />}
        </button>
        <button
          type="button"
          onClick={handleRefresh}
          className="p-2 lg:p-1 text-slate-400 hover:text-slate-100 hover:bg-slate-700 rounded transition-colors shrink-0"
          title="Refresh"
        >
          <RefreshCw className={`w-4 h-4 lg:w-3.5 lg:h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </form>

      {/* Error state */}
      {error && (
        <div className="px-3 py-2 bg-rose-500/10 border-b border-rose-500/20">
          <p className="text-xs text-rose-300" role="alert">{error}</p>
        </div>
      )}

      {/* Content */}
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
        {isMobile && filePreviewPane ? (
          /* Mobile: the open file stacks over the list */
          filePreviewPane
        ) : (
          /* Desktop: the explorer always lives in the same panel so its DOM
             (and scroll position) survives opening/closing a file; the open
             file mounts as a conditional second panel (id/order keep the
             layout stable across the transition). */
          <PanelGroup direction="horizontal" autoSaveId="files-explorer-split">
            <Panel id="files-list" order={1} defaultSize={28} minSize={16} className="flex flex-col min-w-0">
              {fileListPane}
            </Panel>
            {splitMode && filePreviewPane && (
              <>
                <PanelResizeHandle className="w-1 cursor-col-resize bg-slate-700/70 transition-colors hover:bg-blue-300/60" />
                <Panel id="files-preview" order={2} defaultSize={72} minSize={30} className="flex flex-col min-w-0">
                  {filePreviewPane}
                </Panel>
              </>
            )}
          </PanelGroup>
        )}
      </div>

      {/* Context Menu */}
      {contextMenu.visible && (
        <div
          ref={contextMenuRef}
          className={`fixed z-50 min-w-[11rem] ${MENU_SURFACE}`}
          style={{ top: contextMenu.y, left: contextMenu.x }}
        >
          {contextMenu.file && (
            <>
              <button
                onClick={() => handleDownload(selectedFiles.size > 1 ? undefined : (contextMenu.file ? [contextMenu.file] : undefined))}
                disabled={isDownloading}
                className={`${MENU_ITEM} max-lg:py-2.5`}
              >
                <Download className="w-4 h-4" />
                Download{selectedFiles.size > 1 ? ` (${selectedFiles.size} items)` : ''}
              </button>
              <button
                onClick={handleCopyLocation}
                className={`${MENU_ITEM} max-lg:py-2.5 ${
                  copyStatus === 'copied' ? '!text-emerald-300' : copyStatus === 'error' ? '!text-rose-300' : ''
                }`}
              >
                {copyStatus === 'copied' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                {copyStatus === 'copied'
                  ? 'Copied'
                  : copyStatus === 'error'
                    ? 'Copy failed'
                    : `Copy Location${selectedFiles.size > 1 ? ` (${selectedFiles.size} items)` : ''}`}
              </button>
              <button
                onClick={() => handleRename(contextMenu.file!)}
                className={`${MENU_ITEM} max-lg:py-2.5`}
              >
                <Pencil className="w-4 h-4" />
                Rename
              </button>
              <button
                onClick={() => handleDelete()}
                className={`${MENU_ITEM_DANGER} max-lg:py-2.5`}
              >
                <Trash2 className="w-4 h-4" />
                Delete{selectedFiles.size > 1 ? ` (${selectedFiles.size} items)` : ''}
              </button>
              <div className="my-1 border-t border-slate-700/70" />
            </>
          )}
          <button
            onClick={handleNewFile}
            className={`${MENU_ITEM} max-lg:py-2.5`}
          >
            <FilePlus className="w-4 h-4" />
            New file
          </button>
          <button
            onClick={handleNewFolder}
            className={`${MENU_ITEM} max-lg:py-2.5`}
          >
            <FolderPlus className="w-4 h-4" />
            New folder
          </button>
        </div>
      )}

      {renameDialog.visible && renameDialog.file && (
        <NameDialog
          title={renameDialog.file.isDirectory ? 'Rename folder' : 'Rename file'}
          value={renameDialog.newName}
          confirmLabel="Rename"
          onChange={(newName) => setRenameDialog({ ...renameDialog, newName })}
          onSubmit={submitRename}
          onCancel={() => setRenameDialog({ visible: false, file: null, newName: '' })}
        />
      )}

      {newFolderDialog.visible && (
        <NameDialog
          title="New folder"
          value={newFolderDialog.name}
          placeholder="Folder name"
          confirmLabel="Create"
          onChange={(name) => setNewFolderDialog({ ...newFolderDialog, name })}
          onSubmit={submitNewFolder}
          onCancel={() => setNewFolderDialog({ visible: false, name: '' })}
        />
      )}

      {newFileDialog.visible && (
        <NameDialog
          title="New file"
          value={newFileDialog.name}
          placeholder="script.js"
          confirmLabel="Create"
          onChange={(name) => setNewFileDialog({ ...newFileDialog, name })}
          onSubmit={submitNewFile}
          onCancel={() => setNewFileDialog({ visible: false, name: '' })}
        />
      )}
    </div>
  );
};

/** Name a file or folder: one field, Enter to confirm, Escape to cancel. */
const NameDialog: React.FC<{
  title: string;
  value: string;
  placeholder?: string;
  confirmLabel: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}> = ({ title, value, placeholder, confirmLabel, onChange, onSubmit, onCancel }) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onCancel}>
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="w-full max-w-sm rounded-xl border border-slate-700/70 bg-slate-800 shadow-2xl"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="px-5 pb-4 pt-5">
        <h3 className="mb-3 text-[15px] font-semibold text-slate-100">{title}</h3>
        <input
          type="text"
          value={value}
          aria-label={title}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onSubmit();
            if (e.key === 'Escape') onCancel();
          }}
          placeholder={placeholder}
          className={inputClass()}
          autoFocus
        />
      </div>
      <div className="flex justify-end gap-2 border-t border-slate-700/70 px-5 py-3">
        <EditorButton onClick={onCancel}>Cancel</EditorButton>
        <EditorButton primary onClick={onSubmit}>{confirmLabel}</EditorButton>
      </div>
    </div>
  </div>
);

export default WorkerFilesPanel;
