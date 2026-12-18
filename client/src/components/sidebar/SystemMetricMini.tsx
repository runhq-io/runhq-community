import React from 'react';
import { useServerStatusStore } from '@runhq/ui';

/**
 * Mini three-bar equalizer showing CPU / Mem / Disk pressure. Doubles as
 * the Dashboard nav button's leading icon, so CPU / Mem / Disk pressure
 * is glanceable from any page (and visible even when the sidebar collapses
 * to its narrow rail state).
 */
export const SystemMetricMini: React.FC = () => {
  const usage = useServerStatusStore((s) => s.systemUsage);
  if (!usage) return null;
  const bars: Array<{ label: string; percent: number }> = [
    { label: 'CPU', percent: usage.cpu.percent },
    { label: 'Mem', percent: usage.memory.usedPercent },
  ];
  if (usage.disk) bars.push({ label: 'Disk', percent: usage.disk.usedPercent });
  // Threshold colors mirror SystemUsagePanel.usageBarColor so the sidebar mini
  // and the dashboard card agree at a glance.
  const barFill = (p: number) =>
    p > 90 ? 'bg-red-500' : p > 70 ? 'bg-yellow-500' : 'bg-blue-400';
  return (
    <span
      className="flex items-end gap-[3px] h-3.5 w-4 shrink-0"
      title={bars.map((b) => `${b.label} ${Math.round(b.percent)}%`).join(' · ')}
      aria-label="System usage indicator"
    >
      {bars.map((b) => (
        <span
          key={b.label}
          className="w-[3px] bg-slate-700/80 rounded-[1px] overflow-hidden flex flex-col justify-end h-full"
        >
          <span
            className={`${barFill(b.percent)} w-full block transition-all`}
            style={{ height: `${Math.max(4, Math.min(100, b.percent))}%` }}
          />
        </span>
      ))}
    </span>
  );
};
