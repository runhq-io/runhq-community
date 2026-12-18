import React, { useMemo, useState } from 'react';
import {
  BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer,
} from 'recharts';
import type { MemberActivityBucket, MemberCommitBucket } from '@runhq/server-protocol';
import { Bot } from 'lucide-react';

const COLORS = [
  '#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6',
  '#ec4899', '#06b6d4', '#84cc16', '#f97316', '#6366f1',
];
const OTHERS_COLOR = '#64748b';
const OTHERS_KEY = '__others__';
const AGENT_OPACITY = 0.7;
const MAX_SERIES = 10;

type ActivityMetric = 'total' | 'created' | 'completed' | 'assigned' | 'comments';
export type Metric = 'commits' | ActivityMetric;
export type ChartType = 'bar' | 'line';

const METRIC_OPTIONS: { value: Metric; label: string; empty: string }[] = [
  { value: 'commits', label: 'Commits', empty: 'No commits in this time range' },
  { value: 'total', label: 'Total activity', empty: 'No activity in this time range' },
  { value: 'created', label: 'Tasks created', empty: 'No tasks created in this time range' },
  { value: 'completed', label: 'Tasks completed', empty: 'No tasks completed in this time range' },
  { value: 'assigned', label: 'Agents assigned', empty: 'No agents assigned in this time range' },
  { value: 'comments', label: 'Comments', empty: 'No comments in this time range' },
];

const CHART_TYPES: { value: ChartType; label: string }[] = [
  { value: 'bar', label: 'Bars' },
  { value: 'line', label: 'Lines' },
];

const METRIC_STORAGE_KEY = 'runhq:reports:members-chart-metric';
const CHART_TYPE_STORAGE_KEY = 'runhq:reports:members-chart-type';

function readStored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage unavailable (private mode, quota) — the choice lasts for this view only.
  }
}

interface Props {
  buckets: MemberActivityBucket[];
  commitBuckets: MemberCommitBucket[];
  /** Projects whose git history could not be read — their commits are missing. */
  unreadableProjects?: string[];
}

/** One member's value in one period, whatever the metric. */
interface Point {
  userId: string;
  userName: string;
  isAgent: boolean;
  value: number;
}

interface Series {
  period: string;
  points: Point[];
}

interface MemberInfo {
  key: string;
  name: string;
  isAgent: boolean;
  color: string;
}

function seriesFor(metric: Metric, buckets: MemberActivityBucket[], commitBuckets: MemberCommitBucket[]): Series[] {
  if (metric === 'commits') {
    return commitBuckets.map(b => ({
      period: b.period,
      points: b.members.map(m => ({ userId: m.userId, userName: m.userName, isAgent: false, value: m.commits })),
    }));
  }
  return buckets.map(b => ({
    period: b.period,
    points: b.members.map(m => ({ userId: m.userId, userName: m.userName, isAgent: m.isAgent, value: m[metric] })),
  }));
}

/**
 * Per-member contributions over time — one chart, with the metric (commits or
 * a task-activity count) and the form (stacked bars or lines) chosen by the
 * viewer.
 */
export function MemberActivityCharts({ buckets, commitBuckets, unreadableProjects = [] }: Props) {
  const [metric, setMetricState] = useState<Metric>(() =>
    readStored(METRIC_STORAGE_KEY, METRIC_OPTIONS.map(o => o.value), 'commits'));
  const [chartType, setChartTypeState] = useState<ChartType>(() =>
    readStored(CHART_TYPE_STORAGE_KEY, CHART_TYPES.map(o => o.value), 'bar'));

  const setMetric = (m: Metric) => { setMetricState(m); writeStored(METRIC_STORAGE_KEY, m); };
  const setChartType = (t: ChartType) => { setChartTypeState(t); writeStored(CHART_TYPE_STORAGE_KEY, t); };

  // Colors are assigned once across BOTH sources, ranked by everything a
  // member did (commits + task activity), so a person keeps their color when
  // the viewer switches metric. Aggregated by userId (stable identifier) —
  // never by userName, since a user who renames mid-window appears with
  // different names across buckets. Buckets arrive in ascending period order,
  // so overwriting `name` leaves the most recent display name.
  const colorByKey = useMemo(() => {
    const totals = new Map<string, number>();
    const add = (series: Series[]) => {
      for (const s of series) for (const p of s.points) totals.set(p.userId, (totals.get(p.userId) ?? 0) + p.value);
    };
    add(seriesFor('commits', buckets, commitBuckets));
    add(seriesFor('total', buckets, commitBuckets));
    const ranked = Array.from(totals.entries()).sort((a, b) => b[1] - a[1]);
    return new Map(ranked.map(([key], i) => [key, COLORS[i % COLORS.length]]));
  }, [buckets, commitBuckets]);

  const series = useMemo(() => seriesFor(metric, buckets, commitBuckets), [metric, buckets, commitBuckets]);

  // The members this metric shows: its top contributors in the window, the
  // rest folded into "Others".
  const memberInfos: MemberInfo[] = useMemo(() => {
    const byUser = new Map<string, { name: string; isAgent: boolean; total: number }>();
    for (const s of series) {
      for (const p of s.points) {
        const existing = byUser.get(p.userId);
        if (existing) {
          existing.total += p.value;
          if (p.userName) existing.name = p.userName;
          existing.isAgent = existing.isAgent || p.isAgent;
        } else {
          byUser.set(p.userId, { name: p.userName, isAgent: p.isAgent, total: p.value });
        }
      }
    }
    const sorted = Array.from(byUser.entries())
      .filter(([, info]) => info.total > 0)
      .sort((a, b) => b[1].total - a[1].total);

    const infos: MemberInfo[] = sorted.slice(0, MAX_SERIES).map(([key, info]) => ({
      key,
      name: info.name,
      isAgent: info.isAgent,
      color: colorByKey.get(key) ?? OTHERS_COLOR,
    }));
    if (sorted.length > MAX_SERIES) {
      infos.push({ key: OTHERS_KEY, name: 'Others', isAgent: false, color: OTHERS_COLOR });
    }
    return infos;
  }, [series, colorByKey]);

  // Recharts-friendly rows (one object per period), keyed by userId so legend
  // and series are stable across renames within the window.
  const data = useMemo(() => {
    const shown = new Set(memberInfos.map(m => m.key));
    return series.map(s => {
      const row: Record<string, string | number> = { period: s.period };
      for (const p of s.points) {
        if (shown.has(p.userId)) {
          row[p.userId] = p.value;
        } else if (p.value > 0) {
          row[OTHERS_KEY] = ((row[OTHERS_KEY] as number) || 0) + p.value;
        }
      }
      return row;
    });
  }, [series, memberInfos]);

  if (buckets.length === 0 && commitBuckets.length === 0) return null;

  const metricOption = METRIC_OPTIONS.find(o => o.value === metric)!;
  const btnBase = 'px-2.5 py-0.5 text-xs rounded transition-colors';
  const btnActive = 'bg-blue-300 text-slate-950';
  const btnInactive = 'bg-slate-700 text-slate-400 hover:text-white hover:bg-slate-600';

  // An array, not a fragment: Recharts finds its axes among the chart's direct children.
  const axes = [
    <CartesianGrid key="grid" strokeDasharray="3 3" stroke="#334155" />,
    <XAxis key="x" dataKey="period" tick={{ fontSize: 11, fill: '#94a3b8' }} />,
    <YAxis key="y" tick={{ fontSize: 11, fill: '#94a3b8' }} allowDecimals={false} />,
    <Tooltip
      key="tooltip"
      contentStyle={{ backgroundColor: '#1e293b', border: '1px solid #334155', borderRadius: '6px', fontSize: '12px' }}
      labelStyle={{ color: '#e2e8f0', fontWeight: 600 }}
      itemStyle={{ color: '#cbd5e1' }}
    />,
  ];

  return (
    <div>
      <div className="flex items-center gap-3 px-4 pt-3 pb-1 flex-wrap">
        <h3 className="text-xs text-slate-400 uppercase tracking-wider">Contributions</h3>
        <select
          value={metric}
          onChange={(e) => setMetric(e.target.value as Metric)}
          aria-label="Metric"
          className="text-xs bg-slate-700 text-slate-300 border border-slate-600 rounded px-2 py-0.5 outline-none focus:ring-1 focus:ring-blue-500"
        >
          {METRIC_OPTIONS.map(opt => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
        <div className="flex items-center gap-1" role="group" aria-label="Chart type">
          {CHART_TYPES.map(t => (
            <button
              key={t.value}
              onClick={() => setChartType(t.value)}
              aria-pressed={chartType === t.value}
              className={`${btnBase} ${chartType === t.value ? btnActive : btnInactive}`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap gap-x-4 gap-y-1 px-4 py-1.5 text-xs min-h-[26px]">
        {memberInfos.map(m => (
          <span key={m.key} className="flex items-center gap-1 text-slate-300">
            <span
              className="inline-block w-2.5 h-2.5 rounded-sm"
              style={{ backgroundColor: m.color, opacity: m.isAgent ? AGENT_OPACITY : 1 }}
            />
            {m.isAgent && <Bot className="w-3 h-3 text-slate-500" />}
            {m.name}
          </span>
        ))}
      </div>

      {memberInfos.length === 0 ? (
        <div className="h-[250px] flex items-center justify-center text-sm text-slate-500">{metricOption.empty}</div>
      ) : (
        <ResponsiveContainer width="100%" height={250}>
          {chartType === 'bar' ? (
            <BarChart data={data} margin={{ top: 4, right: 16, left: 0, bottom: 4 }}>
              {axes}
              {memberInfos.map(m => (
                <Bar
                  key={m.key}
                  dataKey={m.key}
                  name={m.name}
                  stackId="contributions"
                  fill={m.color}
                  fillOpacity={m.isAgent ? AGENT_OPACITY : 1}
                />
              ))}
            </BarChart>
          ) : (
            <LineChart data={data} margin={{ top: 4, right: 16, left: 0, bottom: 4 }}>
              {axes}
              {memberInfos.map(m => (
                <Line
                  key={m.key}
                  type="monotone"
                  dataKey={m.key}
                  name={m.name}
                  stroke={m.color}
                  strokeOpacity={m.isAgent ? AGENT_OPACITY : 1}
                  strokeWidth={2}
                  dot={false}
                  connectNulls
                />
              ))}
            </LineChart>
          )}
        </ResponsiveContainer>
      )}

      {metric === 'commits' && unreadableProjects.length > 0 && (
        <p className="px-4 pt-1 text-xs text-amber-400">
          Missing commits from {unreadableProjects.join(', ')} — the history could not be read.
        </p>
      )}
    </div>
  );
}
