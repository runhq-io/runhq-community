import React, { useEffect, useState, useRef } from 'react';
import { Server, Terminal as TerminalIcon, Circle, XCircle, CheckCircle2, Power } from 'lucide-react';

interface SSHConsoleProps {
  agentId: string;
  isActive: boolean;
}

interface SSHConnectionInfo {
  connected: boolean;
  host: string | null;
  username: string | null;
  port: number | null;
}

interface CommandEntry {
  id: string;
  command: string;
  startTimestamp: number;
  endTimestamp?: number;
  output: string;
  exitCode?: number;
  isRunning: boolean;
}

export const SSHConsole: React.FC<SSHConsoleProps> = ({ agentId, isActive }) => {
  const [connectionInfo, setConnectionInfo] = useState<SSHConnectionInfo>({
    connected: false,
    host: null,
    username: null,
    port: null,
  });
  const [commands, setCommands] = useState<CommandEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isDisconnecting, setIsDisconnecting] = useState(false);
  const consoleEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const isAtBottomRef = useRef(true);
  const commandIdCounter = useRef(0);
  const currentCommandIdRef = useRef<string | null>(null);

  // Handle disconnect button click
  const handleDisconnect = async () => {
    if (!connectionInfo.connected || isDisconnecting) return;

    setIsDisconnecting(true);
    try {
      const result = await window.server?.ssh?.disconnect(agentId);
      if (!result?.success && result?.error) {
        setError(result.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to disconnect');
    } finally {
      setIsDisconnecting(false);
    }
  };

  // Track if user is at bottom of scroll
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const handleScroll = () => {
      const threshold = 100;
      const isAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < threshold;
      isAtBottomRef.current = isAtBottom;
    };

    container.addEventListener('scroll', handleScroll);
    return () => container.removeEventListener('scroll', handleScroll);
  }, []);

  // Auto-scroll to bottom only if user is already at bottom
  useEffect(() => {
    if (isAtBottomRef.current) {
      consoleEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [commands]);

  // Fetch initial status and command history when component mounts
  useEffect(() => {
    if (!isActive) return;

    window.server?.ssh?.getStatus(agentId).then((status: SSHConnectionInfo & { commandHistory?: CommandEntry[] }) => {
      setConnectionInfo({
        connected: status.connected,
        host: status.host,
        username: status.username,
        port: status.port,
      });
      // Load persisted command history
      if (status.commandHistory && status.commandHistory.length > 0) {
        setCommands(status.commandHistory);
        // Update the command ID counter to avoid collisions
        const maxId = status.commandHistory.reduce((max: number, cmd: CommandEntry) => {
          const match = cmd.id.match(/cmd-(\d+)/);
          return match ? Math.max(max, parseInt(match[1], 10)) : max;
        }, 0);
        commandIdCounter.current = maxId;
      }
    }).catch(console.error);
  }, [agentId, isActive]);

  // Subscribe to SSH events
  useEffect(() => {
    if (!isActive) return;

    // SSH connected
    const unsubConnected = window.server?.ssh?.onConnected((data: { agentId: string; host: string; username: string; port: number }) => {
      if (data.agentId !== agentId) return;
      setConnectionInfo({
        connected: true,
        host: data.host,
        username: data.username,
        port: data.port,
      });
      setError(null);
    });

    // SSH command started
    const unsubCommandStart = window.server?.ssh?.onCommandStart((data: { agentId: string; command: string; timestamp: number }) => {
      if (data.agentId !== agentId) return;
      const newId = `cmd-${++commandIdCounter.current}`;
      currentCommandIdRef.current = newId;
      setCommands((prev) => [
        ...prev,
        {
          id: newId,
          command: data.command,
          startTimestamp: data.timestamp,
          output: '',
          isRunning: true,
        },
      ]);
    });

    // SSH command output (streaming)
    const unsubCommandOutput = window.server?.ssh?.onCommandOutput((data: { agentId: string; data: string }) => {
      if (data.agentId !== agentId) return;
      const currentId = currentCommandIdRef.current;
      if (!currentId) return;

      setCommands((prev) =>
        prev.map((cmd) =>
          cmd.id === currentId ? { ...cmd, output: cmd.output + data.data } : cmd
        )
      );
    });

    // SSH command ended
    const unsubCommandEnd = window.server?.ssh?.onCommandEnd((data: { agentId: string; timestamp: number; exitCode: number }) => {
      if (data.agentId !== agentId) return;
      const currentId = currentCommandIdRef.current;
      if (!currentId) return;

      setCommands((prev) =>
        prev.map((cmd) =>
          cmd.id === currentId
            ? { ...cmd, endTimestamp: data.timestamp, exitCode: data.exitCode, isRunning: false }
            : cmd
        )
      );
      currentCommandIdRef.current = null;
    });

    // SSH disconnected
    const unsubDisconnected = window.server?.ssh?.onDisconnected((data: { agentId: string }) => {
      if (data.agentId !== agentId) return;
      setConnectionInfo({
        connected: false,
        host: null,
        username: null,
        port: null,
      });
    });

    // SSH error
    const unsubError = window.server?.ssh?.onError((data: { agentId: string; error: string }) => {
      if (data.agentId !== agentId) return;
      setError(data.error);
    });

    return () => {
      unsubConnected?.();
      unsubCommandStart?.();
      unsubCommandOutput?.();
      unsubCommandEnd?.();
      unsubDisconnected?.();
      unsubError?.();
    };
  }, [agentId, isActive]);

  const formatTime = (timestamp: number) => {
    const date = new Date(timestamp);
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };

  const formatDuration = (start: number, end?: number) => {
    if (!end) return '';
    const duration = end - start;
    if (duration < 1000) return `${duration}ms`;
    if (duration < 60000) return `${(duration / 1000).toFixed(1)}s`;
    return `${Math.floor(duration / 60000)}m ${Math.floor((duration % 60000) / 1000)}s`;
  };

  return (
    <div className="h-full flex flex-col bg-slate-900">
      {/* Header */}
      <div className="flex items-center justify-between bg-slate-800 border-b border-slate-700 px-3 py-2">
        <div className="flex items-center gap-2">
          <Server className="w-4 h-4 text-slate-400" />
          <span className="text-sm font-medium text-slate-200">SSH Console</span>
          {connectionInfo.connected ? (
            <span className="flex items-center gap-1 px-2 py-0.5 bg-green-500/20 rounded text-xs text-green-400">
              <Circle className="w-1.5 h-1.5 fill-current" />
              Connected
            </span>
          ) : (
            <span className="flex items-center gap-1 px-2 py-0.5 bg-slate-600/50 rounded text-xs text-slate-400">
              <Circle className="w-1.5 h-1.5" />
              Disconnected
            </span>
          )}
        </div>

        {connectionInfo.connected && connectionInfo.host && (
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1 px-2 py-1 text-xs text-slate-400 bg-slate-700/50 rounded font-mono">
              {connectionInfo.username}@{connectionInfo.host}:{connectionInfo.port}
            </div>
            <button
              onClick={handleDisconnect}
              disabled={isDisconnecting}
              className="flex items-center gap-1 px-2 py-1 text-xs text-red-400 hover:text-red-300 hover:bg-red-500/20 rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              title="Disconnect SSH session"
            >
              <Power className="w-3.5 h-3.5" />
              {isDisconnecting ? 'Disconnecting...' : 'Disconnect'}
            </button>
          </div>
        )}
      </div>

      {/* Console output area */}
      <div ref={scrollContainerRef} className="flex-1 min-h-0 overflow-auto p-2 font-mono text-sm">
        {/* Error display */}
        {error && (
          <div className="mb-2 p-2 bg-red-500/20 border border-red-500/30 rounded text-red-400 text-xs">
            {error}
          </div>
        )}

        {/* No activity state */}
        {commands.length === 0 && !error && (
          <div className="h-full flex items-center justify-center">
            <div className="text-center text-slate-600">
              <Server className="w-10 h-10 mx-auto mb-2 opacity-30" />
              <p className="text-sm">No SSH activity yet</p>
              <p className="text-xs mt-1">Commands will appear here when executed</p>
            </div>
          </div>
        )}

        {/* Command history */}
        {commands.map((cmd) => (
          <div key={cmd.id} className="mb-4 last:mb-0">
            {/* Command header */}
            <div className="flex items-center gap-2 mb-1">
              {cmd.isRunning ? (
                <TerminalIcon className="w-3.5 h-3.5 text-blue-400 animate-pulse" />
              ) : cmd.exitCode === 0 ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-green-400" />
              ) : (
                <XCircle className="w-3.5 h-3.5 text-red-400" />
              )}
              <span className="text-slate-500 text-xs">{formatTime(cmd.startTimestamp)}</span>
              <code className="text-blue-300 flex-1 truncate">{cmd.command}</code>
              {!cmd.isRunning && cmd.endTimestamp && (
                <span className="text-slate-600 text-xs">
                  {formatDuration(cmd.startTimestamp, cmd.endTimestamp)}
                </span>
              )}
              {!cmd.isRunning && cmd.exitCode !== undefined && (
                <span
                  className={`text-xs px-1.5 py-0.5 rounded ${
                    cmd.exitCode === 0 ? 'bg-green-500/20 text-green-400' : 'bg-red-500/20 text-red-400'
                  }`}
                >
                  exit {cmd.exitCode}
                </span>
              )}
            </div>

            {/* Command output */}
            {cmd.output && (
              <pre className="text-slate-300 text-xs bg-slate-800/50 rounded p-2 whitespace-pre-wrap break-all overflow-x-auto max-h-[400px] overflow-y-auto">
                {cmd.output}
              </pre>
            )}
          </div>
        ))}

        {/* Scroll anchor */}
        <div ref={consoleEndRef} />
      </div>

      {/* Footer with read-only notice */}
      <div className="px-3 py-2 bg-slate-800/50 border-t border-slate-700">
        <p className="text-xs text-slate-500 text-center">
          Read-only view - commands are executed by the agent
        </p>
      </div>
    </div>
  );
};

export default SSHConsole;
