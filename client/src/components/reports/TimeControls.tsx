import React, { useRef, useCallback } from 'react';

export type Granularity = 'day' | 'week' | 'month';
type Preset = '7d' | '30d' | '3m' | '6m' | 'all';

interface TimeControlsProps {
  startDate: number;
  endDate: number;
  granularity: Granularity;
  onRangeChange: (start: number, end: number) => void;
  onGranularityChange: (g: Granularity) => void;
}

const PRESETS: { key: Preset; label: string; days: number | null }[] = [
  { key: '7d', label: '7d', days: 7 },
  { key: '30d', label: '30d', days: 30 },
  { key: '3m', label: '3m', days: 90 },
  { key: '6m', label: '6m', days: 180 },
  { key: 'all', label: 'All', days: null },
];

function toDateString(ts: number): string {
  const d = new Date(ts);
  return d.toISOString().split('T')[0];
}

function fromDateString(s: string): number {
  return new Date(s + 'T00:00:00').getTime();
}

function getActivePreset(startDate: number, endDate: number): Preset | null {
  const now = Date.now();
  const diffMs = endDate - startDate;
  const diffDays = Math.round(diffMs / (24 * 60 * 60 * 1000));
  // Only match if endDate is "today" (within 2 hours)
  if (Math.abs(now - endDate) > 2 * 60 * 60 * 1000) return null;
  for (const p of PRESETS) {
    if (p.days === null && startDate === 0) return 'all';
    if (p.days !== null && Math.abs(diffDays - p.days) <= 1) return p.key;
  }
  return null;
}

export function TimeControls({ startDate, endDate, granularity, onRangeChange, onGranularityChange }: TimeControlsProps) {
  const debounceRef = useRef<ReturnType<typeof setTimeout>>();
  const debouncedRangeChange = useCallback((start: number, end: number) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => onRangeChange(start, end), 400);
  }, [onRangeChange]);

  const activePreset = getActivePreset(startDate, endDate);

  const handlePreset = (preset: Preset) => {
    const now = Date.now();
    const p = PRESETS.find(p => p.key === preset)!;
    const start = p.days === null ? 0 : now - p.days * 24 * 60 * 60 * 1000;
    onRangeChange(start, now);
  };

  const btnBase = 'px-2.5 py-1 text-xs rounded transition-colors';
  const btnActive = 'bg-blue-300 text-slate-950';
  const btnInactive = 'bg-slate-700 text-slate-400 hover:text-white hover:bg-slate-600';

  return (
    <div className="flex items-center gap-3 px-4 py-2.5 border-b border-slate-700 flex-wrap">
      {/* Granularity toggle */}
      <div className="flex items-center gap-1">
        <span className="text-[11px] text-slate-500 uppercase tracking-wider mr-1">Granularity</span>
        {(['day', 'week', 'month'] as Granularity[]).map(g => (
          <button
            key={g}
            onClick={() => onGranularityChange(g)}
            className={`${btnBase} ${granularity === g ? btnActive : btnInactive}`}
          >
            {g.charAt(0).toUpperCase() + g.slice(1)}
          </button>
        ))}
      </div>

      {/* Divider */}
      <div className="w-px h-5 bg-slate-600" />

      {/* Preset buttons */}
      <div className="flex items-center gap-1">
        <span className="text-[11px] text-slate-500 uppercase tracking-wider mr-1">Range</span>
        {PRESETS.map(p => (
          <button
            key={p.key}
            onClick={() => handlePreset(p.key)}
            className={`${btnBase} ${activePreset === p.key ? btnActive : btnInactive}`}
          >
            {p.label}
          </button>
        ))}
      </div>

      {/* Divider */}
      <div className="w-px h-5 bg-slate-600" />

      {/* Custom date inputs */}
      <div className="flex items-center gap-2">
        <input
          type="date"
          value={startDate === 0 ? '' : toDateString(startDate)}
          onChange={(e) => {
            if (e.target.value) debouncedRangeChange(fromDateString(e.target.value), endDate);
          }}
          className="text-xs bg-slate-700 text-slate-300 border border-slate-600 rounded px-2 py-1 outline-none focus:ring-1 focus:ring-blue-500"
        />
        <span className="text-slate-500 text-xs">to</span>
        <input
          type="date"
          value={toDateString(endDate)}
          onChange={(e) => {
            if (e.target.value) debouncedRangeChange(startDate, fromDateString(e.target.value) + 24 * 60 * 60 * 1000 - 1);
          }}
          className="text-xs bg-slate-700 text-slate-300 border border-slate-600 rounded px-2 py-1 outline-none focus:ring-1 focus:ring-blue-500"
        />
      </div>
    </div>
  );
}
