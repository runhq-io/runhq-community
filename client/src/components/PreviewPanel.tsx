import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw, ExternalLink, Home } from 'lucide-react';
import { platform } from '@runhq/ui';
import { usePreviewRetry } from '../hooks/usePreviewRetry';
import { initialPreviewFrameSrc, loadPreviewFrame, withPreviewUrl } from '../utils/proxyUrl';
import { PreviewStartingOverlay } from './PreviewStartingOverlay';
import { PREVIEW_IFRAME_SANDBOX, PREVIEW_IFRAME_ALLOW, isWebUrl, previewNavigation } from './previewFrame';

export const PreviewPanel: React.FC<{ previewUrl: string | null }> = ({ previewUrl }) => {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const urlBarFocused = useRef(false);

  // Normalize the previewUrl (home URL) into a real URL
  const homeUrl = useMemo(() => {
    if (!previewUrl) return null;
    const raw = previewUrl.trim();
    if (!raw) return null;
    // Bare number = port on localhost
    if (/^\d+$/.test(raw)) return `http://localhost:${raw}`;
    // Ensure protocol prefix
    return raw.startsWith('http') ? raw : `http://${raw}`;
  }, [previewUrl]);

  // History kept in refs to avoid re-renders that would change iframe src and cause reloads.
  // Only urlBarValue/canGoBack/canGoForward are state (for UI display).
  const historyRef = useRef<string[]>(homeUrl ? [homeUrl] : []);
  const historyIndexRef = useRef(0);
  const [urlBarValue, setUrlBarValue] = useState(homeUrl || '');
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [hasUrl, setHasUrl] = useState(!!homeUrl);
  const [isLoading, setIsLoading] = useState(!!homeUrl);

  // Stable initial src for iframe — only changes when homeUrl changes, not on nav events
  // Null when the preview must be signed in to first (Community): the frame then starts empty, loaded below.
  const initialSrc = useMemo(() => (homeUrl ? initialPreviewFrameSrc(homeUrl) : null), [homeUrl]);
  useEffect(() => {
    if (homeUrl && initialSrc === null && iframeRef.current) loadPreviewFrame(iframeRef.current, homeUrl);
  }, [homeUrl, initialSrc]);


  const currentLocalUrl = useCallback(() => {
    return historyRef.current[historyIndexRef.current] ?? null;
  }, []);

  const {
    status: retryStatus,
    giveUpReason: retryGiveUpReason,
    elapsedSec: retryElapsedSec,
    retry: retryPreview,
    reset: resetRetry,
  } = usePreviewRetry({
    iframeRef,
    currentLocalUrl,
    loadFrame: loadPreviewFrame,
    enabled: !!homeUrl,
  });

  // Reset when home URL changes
  useEffect(() => {
    if (homeUrl) {
      resetRetry();
      historyRef.current = [homeUrl];
      historyIndexRef.current = 0;
      setUrlBarValue(homeUrl);
      setCanGoBack(false);
      setCanGoForward(false);
      setHasUrl(true);
    }
  }, [homeUrl, resetRetry]);

  const updateNavState = useCallback(() => {
    setCanGoBack(historyIndexRef.current > 0);
    setCanGoForward(historyIndexRef.current < historyRef.current.length - 1);
  }, []);

  // Navigate via ref (explicit user action — reloads iframe)
  const navigateTo = useCallback((localUrl: string) => {
    const hist = historyRef.current;
    const idx = historyIndexRef.current;
    if (hist.length === 0) {
      historyRef.current = [localUrl];
      historyIndexRef.current = 0;
    } else {
      historyRef.current = [...hist.slice(0, idx + 1), localUrl];
      historyIndexRef.current = historyRef.current.length - 1;
    }
    if (!urlBarFocused.current) setUrlBarValue(localUrl);
    setHasUrl(true);
    setIsLoading(true);
    updateNavState();
    const iframe = iframeRef.current;
    if (iframe) loadPreviewFrame(iframe, localUrl);
  }, [updateNavState]);

  // Nav script messages — only update URL bar + history refs, NOT iframe src
  useEffect(() => {
    const handleMessage = (e: MessageEvent) => {
      // From this pane's own (untrusted) frame, and only ever a web address: see previewNavigation.
      const reported = previewNavigation(e, iframeRef.current);
      if (reported === null) return;
      const srv = window.server as any;
      const localUrl = srv?.toLocalUrl ? srv.toLocalUrl(reported) : reported;
      setIsLoading(false);
      resetRetry();
      const idx = historyIndexRef.current;
      const current = historyRef.current[idx];
      if (current === localUrl) return;
      historyRef.current = [...historyRef.current.slice(0, idx + 1), localUrl];
      historyIndexRef.current = historyRef.current.length - 1;
      if (!urlBarFocused.current) setUrlBarValue(localUrl);
      setCanGoBack(historyIndexRef.current > 0);
      setCanGoForward(false);
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [resetRetry]);

  const goBack = useCallback(() => {
    if (historyIndexRef.current <= 0) return;
    historyIndexRef.current -= 1;
    const url = historyRef.current[historyIndexRef.current];
    if (!urlBarFocused.current) setUrlBarValue(url);
    setIsLoading(true);
    updateNavState();
    const iframe = iframeRef.current;
    if (iframe) loadPreviewFrame(iframe, url);
  }, [updateNavState]);

  const goForward = useCallback(() => {
    if (historyIndexRef.current >= historyRef.current.length - 1) return;
    historyIndexRef.current += 1;
    const url = historyRef.current[historyIndexRef.current];
    if (!urlBarFocused.current) setUrlBarValue(url);
    setIsLoading(true);
    updateNavState();
    const iframe = iframeRef.current;
    if (iframe) loadPreviewFrame(iframe, url);
  }, [updateNavState]);

  const refresh = useCallback(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    const url = historyRef.current[historyIndexRef.current];
    if (url) {
      resetRetry();
      setIsLoading(true);
      loadPreviewFrame(iframe, url);
    }
  }, [resetRetry]);

  const handleUrlBarSubmit = useCallback((raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (/^\d+$/.test(trimmed)) {
      navigateTo(`http://localhost:${trimmed}`);
      return;
    }
    navigateTo(trimmed.startsWith('http') ? trimmed : `http://${trimmed}`);
  }, [navigateTo]);

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center gap-0.5 px-2 py-1 bg-slate-800 border-b border-slate-700 shrink-0">
        <button onClick={goBack} disabled={!canGoBack}
          className="p-1 hover:bg-slate-700 rounded transition-colors shrink-0 disabled:opacity-30 disabled:cursor-not-allowed" title="Back">
          <ChevronLeft className="w-3.5 h-3.5 text-slate-400" />
        </button>
        <button onClick={goForward} disabled={!canGoForward}
          className="p-1 hover:bg-slate-700 rounded transition-colors shrink-0 disabled:opacity-30 disabled:cursor-not-allowed" title="Forward">
          <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
        </button>
        <button onClick={refresh} disabled={!hasUrl}
          className="p-1 hover:bg-slate-700 rounded transition-colors shrink-0 disabled:opacity-30 disabled:cursor-not-allowed" title="Refresh">
          <RefreshCw className="w-3.5 h-3.5 text-slate-400 hover:text-white" />
        </button>
        {homeUrl && (
          <button onClick={() => navigateTo(homeUrl)}
            className="p-1 hover:bg-slate-700 rounded transition-colors shrink-0" title="Home">
            <Home className="w-3.5 h-3.5 text-slate-400 hover:text-white" />
          </button>
        )}
        <input value={urlBarValue} onChange={(e) => setUrlBarValue(e.target.value)}
          onFocus={() => { urlBarFocused.current = true; }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleUrlBarSubmit(urlBarValue);
              (e.target as HTMLInputElement).blur();
            } else if (e.key === 'Escape') { (e.target as HTMLInputElement).blur(); }
          }}
          onBlur={() => { urlBarFocused.current = false; }}
          className="bg-transparent text-xs text-slate-300 px-1.5 py-1 rounded border border-transparent focus:border-slate-500 focus:bg-slate-700 outline-none min-w-0 flex-1"
          placeholder="Enter URL or port..." />
        <button onClick={() => { const url = historyRef.current[historyIndexRef.current]; if (url) withPreviewUrl(url, (target) => { if (isWebUrl(target)) void platform().navigator.open(target); }); }} disabled={!hasUrl}
          className="p-1 hover:bg-slate-700 rounded transition-colors shrink-0 disabled:opacity-30 disabled:cursor-not-allowed" title="Open in new tab">
          <ExternalLink className="w-3.5 h-3.5 text-slate-400 hover:text-white" />
        </button>
      </div>
      {isLoading && (
        <div className="h-0.5 w-full bg-slate-700 overflow-hidden shrink-0">
          <div className="h-full bg-blue-500 animate-loading-bar" />
        </div>
      )}
      {homeUrl ? (
        <div className="relative flex-1 min-h-0">
          <iframe ref={iframeRef} src={initialSrc ?? undefined}
            className="absolute inset-0 w-full h-full border-0 bg-white" title="Preview"
            sandbox={PREVIEW_IFRAME_SANDBOX} allow={PREVIEW_IFRAME_ALLOW} />
          <PreviewStartingOverlay
            status={retryStatus}
            giveUpReason={retryGiveUpReason}
            elapsedSec={retryElapsedSec}
            onRetry={retryPreview}
          />
        </div>
      ) : (
        <div className="flex-1 flex items-center justify-center bg-slate-850 text-slate-500">
          <p className="text-sm">Enter a URL or port to get started</p>
        </div>
      )}
    </div>
  );
};

export default PreviewPanel;
