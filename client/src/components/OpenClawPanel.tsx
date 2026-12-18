/**
 * OpenClawPanel - Control panel for OpenClaw agents
 *
 * Shows the OpenClaw gateway status and embeds the control UI.
 */

import React, { useEffect, useState, useCallback, useRef } from 'react';
import { useAgent } from '@runhq/ui';
import { Play, Square, RefreshCw, ExternalLink, AlertCircle, Loader2 } from 'lucide-react';

interface OpenClawPanelProps {
  agentId: string;
}

interface OpenClawStatus {
  status: 'running' | 'stopped' | 'starting' | 'error';
  port?: number;
  pid?: number;
  error?: string;
}

export const OpenClawPanel: React.FC<OpenClawPanelProps> = ({ agentId }) => {
  const agent = useAgent(agentId);
  const [status, setStatus] = useState<OpenClawStatus>({ status: 'stopped' });
  const [controlUrl, setControlUrl] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  // Auto-focus iframe when agent is selected or iframe becomes available
  useEffect(() => {
    if (iframeRef.current && controlUrl) {
      // Use requestAnimationFrame + setTimeout to ensure focus happens after render
      requestAnimationFrame(() => {
        setTimeout(() => iframeRef.current?.focus(), 0);
      });
    }
  }, [agentId, controlUrl]);

  // Fetch OpenClaw status
  const fetchStatus = useCallback(async () => {
    if (!agent || agent.runtime !== 'openclaw') return;

    try {
      const result = await window.server?.agents?.getOpenClawStatus?.(agentId);
      if (result?.success) {
        setStatus({
          status: result.status || 'stopped',
          port: result.info?.port,
          pid: result.info?.pid,
        });
        setError(null);
      } else {
        setStatus({ status: 'stopped' });
      }
    } catch (err) {
      console.error('[OpenClawPanel] Failed to fetch status:', err);
      setError(String(err));
    }
  }, [agentId, agent]);

  // Fetch control URL
  const fetchControlUrl = useCallback(async () => {
    if (!agent || agent.runtime !== 'openclaw') return;

    try {
      const result = await window.server?.agents?.getOpenClawUrl?.(agentId);
      if (result?.success && result.url) {
        setControlUrl(result.url);
      } else {
        setControlUrl(null);
      }
    } catch (err) {
      console.error('[OpenClawPanel] Failed to fetch control URL:', err);
    }
  }, [agentId, agent]);

  // Initial fetch and polling
  useEffect(() => {
    fetchStatus();
    fetchControlUrl();

    // Poll for status updates
    const interval = setInterval(() => {
      fetchStatus();
      fetchControlUrl();
    }, 5000);

    return () => clearInterval(interval);
  }, [fetchStatus, fetchControlUrl]);

  // Update status when agent port/pid changes
  useEffect(() => {
    if (agent?.openclawPort && agent?.openclawPid) {
      setStatus({
        status: 'running',
        port: agent.openclawPort,
        pid: agent.openclawPid,
      });
    }
  }, [agent?.openclawPort, agent?.openclawPid]);

  const handleStart = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await window.server?.agents?.startOpenClaw?.(agentId);
      if (result?.success) {
        setStatus({
          status: 'running',
          port: result.port,
          pid: result.pid,
        });
        // Refetch control URL after starting
        setTimeout(fetchControlUrl, 1000);
      } else {
        setError(result?.error || 'Failed to start OpenClaw gateway');
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setIsLoading(false);
    }
  };

  const handleStop = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await window.server?.agents?.stopOpenClaw?.(agentId);
      if (result?.success) {
        setStatus({ status: 'stopped' });
        setControlUrl(null);
      } else {
        setError(result?.error || 'Failed to stop OpenClaw gateway');
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setIsLoading(false);
    }
  };

  const handleRefresh = () => {
    fetchStatus();
    fetchControlUrl();
  };

  const handleOpenExternal = () => {
    if (controlUrl) {
      window.open(controlUrl, '_blank');
    }
  };

  if (!agent) {
    return (
      <div className="h-full flex items-center justify-center text-slate-500">
        <p>Agent not found</p>
      </div>
    );
  }

  if (agent.runtime !== 'openclaw') {
    return (
      <div className="h-full flex items-center justify-center text-slate-500">
        <p>This is not an OpenClaw agent</p>
      </div>
    );
  }

  const isRunning = status.status === 'running';

  return (
    <div className="h-full relative bg-slate-900">
      {/* Floating controls - overlays iframe header */}
      {isRunning && (
        <div className="absolute top-2 right-3 z-10 flex items-center gap-2">
          {status.port && (
            <span className="text-xs text-slate-400 bg-slate-900/80 px-2 py-1 rounded">
              Port: {status.port}
            </span>
          )}
          <button
            onClick={handleRefresh}
            className="p-1.5 rounded text-slate-400 hover:text-white bg-slate-900/80 hover:bg-slate-700 transition-colors"
            title="Refresh status"
            disabled={isLoading}
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
          </button>
          {controlUrl && (
            <button
              onClick={handleOpenExternal}
              className="p-1.5 rounded text-slate-400 hover:text-white bg-slate-900/80 hover:bg-slate-700 transition-colors"
              title="Open in new tab"
            >
              <ExternalLink className="w-4 h-4" />
            </button>
          )}
          <button
            onClick={handleStop}
            disabled={isLoading}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded bg-red-300 hover:bg-red-200 text-slate-950 text-sm font-medium transition-colors disabled:opacity-50"
          >
            {isLoading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Square className="w-4 h-4" />
            )}
            Stop
          </button>
        </div>
      )}

      {/* Error display */}
      {error && (
        <div className="absolute top-0 left-0 right-0 z-10 px-4 py-2 bg-red-500/90">
          <div className="flex items-center gap-2 text-white text-sm">
            <AlertCircle className="w-4 h-4 flex-shrink-0" />
            <span>{error}</span>
          </div>
        </div>
      )}

      {/* Main content - Control UI iframe or placeholder */}
      <div className="h-full">
        {isRunning && controlUrl ? (
          <iframe
            ref={iframeRef}
            src={controlUrl}
            className="w-full h-full border-0"
            title="OpenClaw Control UI"
            allow="clipboard-read; clipboard-write"
            tabIndex={0}
          />
        ) : (
          <div className="h-full flex flex-col items-center justify-center text-slate-500 p-8">
            <div className="w-16 h-16 mb-4 rounded-full bg-slate-800 flex items-center justify-center">
              <svg
                className="w-8 h-8 text-slate-600"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path d="M12 2L2 7l10 5 10-5-10-5z" />
                <path d="M2 17l10 5 10-5" />
                <path d="M2 12l10 5 10-5" />
              </svg>
            </div>
            <h3 className="text-lg font-medium text-slate-400 mb-2">
              OpenClaw Gateway Stopped
            </h3>
            <p className="text-sm text-slate-500 text-center max-w-md mb-4">
              Start the OpenClaw gateway to enable voice and webhook communication channels for this agent.
            </p>
            <button
              onClick={handleStart}
              disabled={isLoading}
              className="flex items-center gap-2 px-4 py-2 rounded-lg bg-green-300 hover:bg-green-200 text-slate-950 font-medium transition-colors disabled:opacity-50"
            >
              {isLoading ? (
                <Loader2 className="w-5 h-5 animate-spin" />
              ) : (
                <Play className="w-5 h-5" />
              )}
              Start Gateway
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default OpenClawPanel;
