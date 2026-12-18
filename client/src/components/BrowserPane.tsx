import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw, ExternalLink, Home, Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { platform } from '@runhq/ui';
import { usePreviewRetry } from '../hooks/usePreviewRetry';
import { initialPreviewFrameSrc, loadPreviewFrame, withPreviewUrl } from '../utils/proxyUrl';
import { PreviewStartingOverlay } from './PreviewStartingOverlay';
import { PREVIEW_IFRAME_SANDBOX, PREVIEW_IFRAME_ALLOW, isWebUrl, previewNavigation } from './previewFrame';

interface Props {
  /** Stable id of the startup entry (used for iframe title — future per-pane state). */
  entryId: string;
  /** Home URL string (raw — bare port becomes localhost:port). */
  homeUrl: string | null;
  /**
   * Channel id — needed by the proxy-error auto-retry effect to subscribe to
   * instance:closed events and stop retrying when preview sessions exit.
   */
  channelId: string;
  /**
   * Whether the channel has any start commands configured. Controls whether the
   * proxy-error auto-retry is active.
   */
  hasStartCommand: boolean;
  /**
   * Ref to the current terminal session list so the proxy-error effect can
   * inspect sessions without re-mounting when the list changes.
   */
  terminalSessionsRef: React.RefObject<Array<{ instanceId: string; commandId?: string }>>;
  /**
   * Bumped by the owning `WorkspaceTabs` after it restarts the preview
   * processes (the Restart button lives in its tab row). A change reloads the
   * iframe so the pane picks up the freshly started dev server.
   */
  restartNonce?: number;
}

export const BrowserPane: React.FC<Props> = ({
  entryId,
  homeUrl,
  channelId,
  hasStartCommand,
  terminalSessionsRef,
  restartNonce,
}) => {
  const { t } = useTranslation('chat');

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const urlBarFocused = useRef(false);

  // History kept in refs to avoid re-renders that would change iframe src and cause reloads.
  // Only urlBarValue/canGoBack/canGoForward are state (for UI display).
  const historyRef = useRef<string[]>(homeUrl ? [homeUrl] : []);
  const historyIndexRef = useRef(0);
  const [urlBarValue, setUrlBarValue] = useState(homeUrl || '');
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [hasUrl, setHasUrl] = useState(!!homeUrl);
  const [isLoading, setIsLoading] = useState(!!homeUrl);
  const [copied, setCopied] = useState(false);


  const probeReady = useCallback(async (port: number): Promise<boolean> => {
    const srv = window.server as any;
    if (!srv?.previewHealth) return false;
    return srv.previewHealth(port);
  }, []);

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
    enabled: hasStartCommand && !!homeUrl,
    channelId,
    terminalSessionsRef,
    probeReady,
  });

  // Reset when home URL CHANGES (subsequent navigations only — never on the
  // initial mount).
  //
  // All of the state this effect sets is already initialized correctly by the
  // useState/useRef initializers above for the first homeUrl. Running it on
  // mount is purely redundant work — except for `resetRetry()`, which is
  // actively harmful: hook-internal useEffects fire before component-body
  // useEffects, so `usePreviewRetry`'s probe-first effect engages first
  // (status='starting', probe loop scheduled) and then this effect immediately
  // calls reset → status='idle', timers cleared, generation bumped. The user
  // is left with the initial 302/refused iframe and no further detection: the
  // backend can come up later and nothing notices.
  //
  // A previous-value ref skips the first run cleanly without entangling this
  // with the engage effect's scheduling.
  const prevHomeUrlRef = useRef(homeUrl);
  useEffect(() => {
    if (prevHomeUrlRef.current === homeUrl) return;
    prevHomeUrlRef.current = homeUrl;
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

  // Silently refresh preview cookie when server session token is refreshed
  useEffect(() => {
    const unsub = (window.server as any).connection.onTokenRefreshed?.(() => {
      const iframe = iframeRef.current;
      if (!iframe) return;
      const url = historyRef.current[historyIndexRef.current];
      if (url) {
        console.log('[BrowserPane] Session token refreshed, reloading iframe to refresh cookie');
        loadPreviewFrame(iframe, url);
      }
    });
    return () => unsub?.();
  }, []);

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

  // Reload the iframe when the owning WorkspaceTabs restarts the preview
  // processes (its tab-row Restart button bumps `restartNonce`). The existing
  // 502 auto-retry effect handles waiting for the dev server to come back up.
  // A previous-value ref skips the initial mount (same pattern as homeUrl above).
  const prevRestartNonceRef = useRef(restartNonce);
  useEffect(() => {
    if (prevRestartNonceRef.current === restartNonce) return;
    prevRestartNonceRef.current = restartNonce;
    refresh();
  }, [restartNonce, refresh]);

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
    <div className="h-full flex flex-col min-h-0">
      {/* Browser toolbar */}
      <div className="flex items-center gap-0.5 px-2 py-1 bg-slate-800 border-b border-slate-700 shrink-0">
        <button onClick={goBack} disabled={!canGoBack}
          className="p-1 hover:bg-slate-700 rounded transition-colors shrink-0 disabled:opacity-30 disabled:cursor-not-allowed" title={t('back')}>
          <ChevronLeft className="w-3.5 h-3.5 text-slate-400" />
        </button>
        <button onClick={goForward} disabled={!canGoForward}
          className="p-1 hover:bg-slate-700 rounded transition-colors shrink-0 disabled:opacity-30 disabled:cursor-not-allowed" title={t('forward')}>
          <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
        </button>
        <button onClick={refresh} disabled={!hasUrl}
          className="p-1 hover:bg-slate-700 rounded transition-colors shrink-0 disabled:opacity-30 disabled:cursor-not-allowed" title={t('refresh')}>
          <RefreshCw className="w-3.5 h-3.5 text-slate-400 hover:text-white" />
        </button>
        {homeUrl && (
          <button onClick={() => navigateTo(homeUrl)}
            className="p-1 hover:bg-slate-700 rounded transition-colors shrink-0" title={t('browserHome')}>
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
          placeholder={t('urlPlaceholder')} />
        <button onClick={() => { const url = historyRef.current[historyIndexRef.current]; if (url) withPreviewUrl(url, (target) => { if (isWebUrl(target)) void platform().navigator.open(target); }); }} disabled={!hasUrl}
          className="p-1 hover:bg-slate-700 rounded transition-colors shrink-0 disabled:opacity-30 disabled:cursor-not-allowed" title={t('openInNewTab')}>
          <ExternalLink className="w-3.5 h-3.5 text-slate-400 hover:text-white" />
        </button>
        <button
          type="button"
          title={copied ? 'Copied!' : 'Copy preview link'}
          aria-label="Copy preview link"
          disabled={!hasUrl}
          onClick={async () => {
            const url = historyRef.current[historyIndexRef.current];
            if (!url) return;
            const clean = (window.server as any)?.toProxyUrl?.(url, { withToken: false }) ?? url;
            try {
              await navigator.clipboard.writeText(clean);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            } catch (err) {
              console.error('Clipboard write failed', err);
            }
          }}
          className="p-1 hover:bg-slate-700 rounded transition-colors shrink-0 disabled:opacity-30 disabled:cursor-not-allowed"
        >
          <Copy className={`w-3.5 h-3.5 ${copied ? 'text-green-400' : 'text-slate-400 hover:text-white'}`} />
        </button>
      </div>
      {/* Loading bar */}
      {isLoading && (
        <div className="h-0.5 w-full bg-slate-700 overflow-hidden shrink-0">
          <div className="h-full bg-blue-500 animate-loading-bar" />
        </div>
      )}
      {homeUrl ? (
        <div className="relative flex-1 min-h-0">
          <iframe ref={iframeRef} src={initialSrc ?? undefined}
            className="absolute inset-0 w-full h-full border-0 bg-white" title={`Browser ${entryId}`}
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
          <p className="text-sm">{t('enterUrl')}</p>
        </div>
      )}
    </div>
  );
};

export default BrowserPane;
