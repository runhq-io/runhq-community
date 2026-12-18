import { purchasesInApp } from '@runhq/ui/platform/purchases';
import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  Cpu,
  MemoryStick,
  HardDrive,
  ArrowUpCircle,
  Server,
} from 'lucide-react';

export interface SystemUsageData {
  cpu: { percent: number; cores: number; processes?: number };
  memory: { totalBytes: number; usedBytes: number; usedPercent: number };
  disk: { totalBytes: number; usedBytes: number; usedPercent: number } | null;
}

interface SystemUsagePanelProps {
  systemUsage: SystemUsageData;
  serverVersion: string | null;
  serverProvider: string | null;
  isAdmin: boolean;
  /** Open the server-settings page on its Machine section (admin "Upgrade" link). */
  onOpenMachineSettings: () => void;
  /** Open the server-settings page on its Storage section (admin "Clean up" link on the disk row). */
  onOpenStorageSettings?: () => void;
  onProcessCountClick?: () => void;
}

const formatBytes = (bytes: number) => {
  const gb = bytes / (1024 ** 3);
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${(bytes / (1024 ** 2)).toFixed(0)} MB`;
};

const usageBarColor = (percent: number) => percent > 90 ? 'bg-red-500' : percent > 70 ? 'bg-yellow-500' : 'bg-blue-500';
const usageTextColor = (percent: number) => percent > 90 ? 'text-red-400' : percent > 70 ? 'text-yellow-400' : 'text-slate-400';

export const SystemUsagePanel: React.FC<SystemUsagePanelProps> = ({
  systemUsage,
  serverVersion,
  isAdmin,
  onOpenMachineSettings,
  onOpenStorageSettings,
  onProcessCountClick,
}) => {
  const { t } = useTranslation('sidebar');

  return (
    <div className="text-xs">
      {/* Header: Server (version XXX) — matches Agents/Reports card headers on the dashboard */}
      <div className="flex items-center gap-2 px-4 pt-3 pb-2 border-b border-slate-700/40">
        <Server className="w-4 h-4 text-blue-400 shrink-0" />
        <span className="text-sm font-semibold text-slate-200 min-w-0 truncate">
          Server
          {serverVersion && (
            <span className="ml-1.5 font-mono text-[11px] font-normal text-slate-500">
              (version {serverVersion})
            </span>
          )}
        </span>
        {/* "Upgrade" reads as a purchase: not in the Mac App Store build (platform/purchases.ts); Server settings › Machine still resizes. */}
        {isAdmin && purchasesInApp() && (
          <button
            onClick={onOpenMachineSettings}
            className="ml-auto flex items-center gap-1 text-[10px] text-slate-400 hover:text-white transition-colors shrink-0"
          >
            <ArrowUpCircle className="w-3 h-3" />
            {t('upgrade')}
          </button>
        )}
      </div>
      {/* Body: CPU / Memory / Disk usage bars */}
      <div className="px-3 py-2 space-y-1.5">
        {/* CPU */}
        <div className="flex items-center gap-2">
          <Cpu className={`w-3.5 h-3.5 shrink-0 ${usageTextColor(systemUsage.cpu.percent)}`} />
          <div className="flex-1 min-w-0">
            <div className="flex justify-between mb-0.5">
              <span className={usageTextColor(systemUsage.cpu.percent)}>{t('cpu')}{systemUsage.cpu.processes ? <button onClick={onProcessCountClick} className="text-slate-500 hover:text-blue-400 ml-1 transition-colors cursor-pointer">({systemUsage.cpu.processes}{t('processes')})</button> : ''}</span>
              <span className={usageTextColor(systemUsage.cpu.percent)}>{systemUsage.cpu.percent}%</span>
            </div>
            <div className="h-1.5 bg-slate-600 rounded-full overflow-hidden">
              <div className={`h-full rounded-full transition-all ${usageBarColor(systemUsage.cpu.percent)}`} style={{ width: `${systemUsage.cpu.percent}%` }} />
            </div>
          </div>
        </div>
        {/* Memory */}
        <div className="flex items-center gap-2">
          <MemoryStick className={`w-3.5 h-3.5 shrink-0 ${usageTextColor(systemUsage.memory.usedPercent)}`} />
          <div className="flex-1 min-w-0">
            <div className="flex justify-between mb-0.5">
              <span className={usageTextColor(systemUsage.memory.usedPercent)}>{t('mem')} {formatBytes(systemUsage.memory.usedBytes)} / {formatBytes(systemUsage.memory.totalBytes)}</span>
              <span className={usageTextColor(systemUsage.memory.usedPercent)}>{systemUsage.memory.usedPercent}%</span>
            </div>
            <div className="h-1.5 bg-slate-600 rounded-full overflow-hidden">
              <div className={`h-full rounded-full transition-all ${usageBarColor(systemUsage.memory.usedPercent)}`} style={{ width: `${systemUsage.memory.usedPercent}%` }} />
            </div>
          </div>
        </div>
        {/* Disk */}
        {systemUsage.disk && (
          <div className="flex items-center gap-2">
            <HardDrive className={`w-3.5 h-3.5 shrink-0 ${usageTextColor(systemUsage.disk.usedPercent)}`} />
            <div className="flex-1 min-w-0">
              <div className="flex justify-between mb-0.5">
                <span className={usageTextColor(systemUsage.disk.usedPercent)}>
                  {t('disk')} {formatBytes(systemUsage.disk.usedBytes)} / {formatBytes(systemUsage.disk.totalBytes)}
                  {isAdmin && onOpenStorageSettings && (
                    <button
                      type="button"
                      onClick={onOpenStorageSettings}
                      className="text-slate-500 hover:text-blue-400 ml-1 transition-colors cursor-pointer"
                    >
                      ({t('cleanUp')})
                    </button>
                  )}
                </span>
                <span className={usageTextColor(systemUsage.disk.usedPercent)}>{systemUsage.disk.usedPercent}%</span>
              </div>
              <div className="h-1.5 bg-slate-600 rounded-full overflow-hidden">
                <div className={`h-full rounded-full transition-all ${usageBarColor(systemUsage.disk.usedPercent)}`} style={{ width: `${systemUsage.disk.usedPercent}%` }} />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
