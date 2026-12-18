import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Skull, ArrowUp, ArrowDown } from 'lucide-react';
import { DANGER_BUTTON, Dialog, SECONDARY_BUTTON } from './dialog/Dialog';
import { SearchBox, StatusChip, type ChipTone } from './users/crmControls';

interface ProcessInfo {
  pid: number;
  name: string;
  command: string;
  cpu: number;
  memory: number;
  rss: number;
  user: string;
  status: string;
}

type SortColumn = 'pid' | 'name' | 'cpu' | 'memory' | 'rss' | 'user' | 'status';

interface ProcessManagerModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const formatBytes = (bytes: number) => {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
};

export const ProcessManagerModal: React.FC<ProcessManagerModalProps> = ({ isOpen, onClose }) => {
  const { t } = useTranslation('processes');
  const [processes, setProcesses] = useState<ProcessInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [sortCol, setSortCol] = useState<SortColumn>('cpu');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [killConfirm, setKillConfirm] = useState<ProcessInfo | null>(null);
  const [killResult, setKillResult] = useState<{ message: string; isError: boolean } | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchProcesses = useCallback(async () => {
    try {
      const data = await window.server?.getProcesses?.();
      if (data) setProcesses(data);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      setProcesses([]);
      setSearch('');
      setKillConfirm(null);
      setKillResult(null);
      if (intervalRef.current) clearInterval(intervalRef.current);
      return;
    }
    setLoading(true);
    fetchProcesses();
    intervalRef.current = setInterval(fetchProcesses, 3000);
    return () => { if (intervalRef.current) clearInterval(intervalRef.current); };
  }, [isOpen, fetchProcesses]);

  // Clear kill result after 3s
  useEffect(() => {
    if (!killResult) return;
    const t = setTimeout(() => setKillResult(null), 3000);
    return () => clearTimeout(t);
  }, [killResult]);

  if (!isOpen) return null;

  const handleSort = (col: SortColumn) => {
    if (sortCol === col) {
      setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    } else {
      setSortCol(col);
      setSortDir(col === 'pid' || col === 'name' || col === 'user' || col === 'status' ? 'asc' : 'desc');
    }
  };

  const handleKill = async (proc: ProcessInfo, signal: string) => {
    const result = await window.server?.killProcess?.(proc.pid, signal);
    if (result?.success) {
      setKillResult({ message: result.message || `Sent ${signal} to ${proc.name} (${proc.pid})`, isError: false });
    } else {
      setKillResult({ message: result?.error || 'Failed to kill process', isError: true });
    }
    setKillConfirm(null);
    // Refresh immediately
    fetchProcesses();
  };

  const q = search.toLowerCase();
  const filtered = processes.filter(p =>
    !q || p.name.toLowerCase().includes(q) || p.command.toLowerCase().includes(q) ||
    p.user.toLowerCase().includes(q) || String(p.pid).includes(q)
  );

  filtered.sort((a, b) => {
    let aVal: any = a[sortCol];
    let bVal: any = b[sortCol];
    if (typeof aVal === 'string') { aVal = aVal.toLowerCase(); bVal = (bVal as string).toLowerCase(); }
    if (aVal < bVal) return sortDir === 'asc' ? -1 : 1;
    if (aVal > bVal) return sortDir === 'asc' ? 1 : -1;
    return 0;
  });

  const SortIcon = ({ col }: { col: SortColumn }) => {
    if (sortCol !== col) return null;
    return sortDir === 'asc'
      ? <ArrowUp className="ml-1 inline h-3 w-3 text-blue-300" aria-hidden />
      : <ArrowDown className="ml-1 inline h-3 w-3 text-blue-300" aria-hidden />;
  };

  const statusTone = (status: string): ChipTone => {
    switch (status) {
      case 'Running': return 'good';
      case 'Zombie': return 'bad';
      case 'Stopped': return 'warn';
      default: return 'neutral';
    }
  };

  const cpuColor = (cpu: number) => cpu > 50 ? 'text-rose-300 font-semibold' : cpu > 10 ? 'text-amber-300 font-medium' : 'text-slate-300';

  const Th = ({ col, align = 'left', className = '', children }: { col?: SortColumn; align?: 'left' | 'right'; className?: string; children?: React.ReactNode }) => (
    <th
      scope="col"
      aria-sort={col && sortCol === col ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}
      className={`whitespace-nowrap px-4 py-2.5 text-xs font-semibold text-slate-400 ${align === 'right' ? 'text-right' : 'text-left'} ${className}`}
    >
      {col ? (
        <button type="button" onClick={() => handleSort(col)} className="inline-flex items-center hover:text-slate-100">
          {children}<SortIcon col={col} />
        </button>
      ) : children}
    </th>
  );

  return (
    <>
      <Dialog
        title={t('title')}
        purpose={`${processes.length}${t('processCount')}${search ? ` (${filtered.length}${t('shown')})` : ''}`}
        onClose={onClose}
        size="wide"
        fill
        flush
        toolbar={
          <div className="pb-3">
            <SearchBox value={search} onChange={setSearch} placeholder={t('searchPlaceholder')} />
          </div>
        }
      >
        {killResult && (
          <p
            role={killResult.isError ? 'alert' : 'status'}
            className={`mx-6 mb-2 text-sm ${killResult.isError ? 'text-rose-300' : 'text-emerald-300'}`}
          >
            {killResult.message}
          </p>
        )}
        <table className="w-full text-sm">
          <thead className="sticky top-0 z-10 border-b border-slate-700/70 bg-slate-900">
            <tr>
              <Th col="pid" className="pl-6">{t('headerPid')}</Th>
              <Th col="name">{t('headerName')}</Th>
              <Th col="cpu" align="right">{t('headerCpu')}</Th>
              <Th col="memory" align="right">{t('headerMemory')}</Th>
              <Th col="rss" align="right" className="hidden sm:table-cell">{t('headerRam')}</Th>
              <Th col="user" className="hidden md:table-cell">{t('headerUser')}</Th>
              <Th>{t('headerStatus')}</Th>
              <Th className="w-12 pr-6"><span className="sr-only">{t('killProcess')}</span></Th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-700/60">
            {filtered.map(p => (
              <tr key={p.pid} className="group transition-colors hover:bg-slate-800/60">
                <td className="py-2 pl-6 pr-4 font-mono text-xs tabular-nums text-slate-400">{p.pid}</td>
                <td className="max-w-[220px] truncate px-4 py-2 font-medium text-slate-100" title={p.command}>{p.name}</td>
                <td className={`px-4 py-2 text-right tabular-nums ${cpuColor(p.cpu)}`}>{p.cpu.toFixed(1)}</td>
                <td className="px-4 py-2 text-right tabular-nums text-slate-300">{p.memory.toFixed(1)}</td>
                <td className="hidden px-4 py-2 text-right tabular-nums text-slate-400 sm:table-cell">{formatBytes(p.rss)}</td>
                <td className="hidden px-4 py-2 text-slate-400 md:table-cell">{p.user}</td>
                <td className="px-4 py-2"><StatusChip tone={statusTone(p.status)}>{p.status}</StatusChip></td>
                <td className="py-2 pl-4 pr-6 text-right">
                  <button
                    type="button"
                    onClick={() => setKillConfirm(p)}
                    className="rounded-md p-1 text-slate-400 opacity-0 transition-colors hover:bg-rose-500/10 hover:text-rose-300 focus:opacity-100 group-hover:opacity-100"
                    title={t('killProcess')}
                    aria-label={`${t('killProcess')} ${p.name}`}
                  >
                    <Skull className="h-3.5 w-3.5" />
                  </button>
                </td>
              </tr>
            ))}
            {filtered.length === 0 && !loading && (
              <tr>
                <td colSpan={8} className="px-6 py-10 text-center text-slate-400">
                  {search ? t('noMatches') : t('noProcesses')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Dialog>

      {killConfirm && (
        <Dialog
          title={t('terminateProcess')}
          purpose={t('confirmTerminate')}
          onClose={() => setKillConfirm(null)}
          size="md"
          role="alertdialog"
          layer="raised"
          footer={
            <>
              <button type="button" onClick={() => setKillConfirm(null)} className={SECONDARY_BUTTON}>{t('cancel')}</button>
              <button type="button" onClick={() => handleKill(killConfirm, 'SIGTERM')} className={SECONDARY_BUTTON}>{t('sigterm')}</button>
              <button type="button" onClick={() => handleKill(killConfirm, 'SIGKILL')} className={DANGER_BUTTON}>{t('sigkill')}</button>
            </>
          }
        >
          <div className="rounded-lg border border-slate-700/70 bg-slate-800/50 px-3.5 py-2.5">
            <p className="text-sm font-medium text-slate-100">
              {killConfirm.name} <span className="font-mono text-xs font-normal text-slate-400">{t('labelPid')} {killConfirm.pid}</span>
            </p>
            <p className="mt-1 truncate font-mono text-xs text-slate-400" title={killConfirm.command}>{killConfirm.command}</p>
          </div>
        </Dialog>
      )}
    </>
  );
};
