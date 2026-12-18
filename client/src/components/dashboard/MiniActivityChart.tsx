import React, { useMemo } from 'react';
import { BarChart, Bar, Tooltip, ResponsiveContainer, XAxis } from 'recharts';
import type { MemberActivityBucket } from '@runhq/server-protocol';

const CHART_HEIGHT = 80;

interface MiniActivityChartProps {
  buckets: MemberActivityBucket[];
  loading?: boolean;
}

interface DailyTotal {
  period: string;
  total: number;
}

function formatPeriod(period: string): string {
  // Period from the server is an ISO date like "2026-05-10". Render as "May 10".
  const d = new Date(period + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return period;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

const MiniTooltip: React.FC<{ active?: boolean; payload?: Array<{ payload: DailyTotal }> }> = ({ active, payload }) => {
  if (!active || !payload?.length) return null;
  const { period, total } = payload[0].payload;
  return (
    <div className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs shadow-lg">
      <div className="text-slate-300 font-medium">{formatPeriod(period)}</div>
      <div className="text-slate-400 tabular-nums">
        {total} {total === 1 ? 'event' : 'events'}
      </div>
    </div>
  );
};

export const MiniActivityChart: React.FC<MiniActivityChartProps> = ({ buckets, loading }) => {
  const data = useMemo<DailyTotal[]>(() => {
    return buckets.map((bucket) => ({
      period: bucket.period,
      total: bucket.members.reduce((sum, m) => sum + m.total, 0),
    }));
  }, [buckets]);

  const allZero = data.length === 0 || data.every((d) => d.total === 0);

  if (loading) {
    return (
      <div
        className="w-full flex items-center justify-center"
        style={{ height: CHART_HEIGHT }}
        aria-label="Loading activity chart"
      >
        <div className="h-1 w-12 bg-slate-700/60 rounded-full animate-pulse" />
      </div>
    );
  }

  if (allZero) {
    return (
      <div
        className="w-full flex items-center justify-center text-xs text-slate-400"
        style={{ height: CHART_HEIGHT }}
      >
        No activity in the last 30 days
      </div>
    );
  }

  return (
    // The bars take the accent through `currentColor`, so they follow the
    // palette instead of carrying a colour of their own.
    <div className="w-full text-blue-300/70" style={{ height: CHART_HEIGHT }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 4, right: 4, left: 4, bottom: 0 }}>
          <XAxis dataKey="period" hide />
          <Tooltip
            cursor={{ fill: 'currentColor', fillOpacity: 0.08 }}
            content={<MiniTooltip />}
          />
          <Bar dataKey="total" fill="currentColor" radius={[2, 2, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
};

export default MiniActivityChart;
