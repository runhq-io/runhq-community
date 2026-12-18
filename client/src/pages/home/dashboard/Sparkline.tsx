/**
 * Sparkline — a server card's traffic trend: one series, one hue, no axes.
 *
 * It follows the stat-tile contract: the trend is context for the number
 * beside it, not a chart in its own right, so there is no legend (a single
 * series needs none), no grid, and no y-labels — the line's shape is the whole
 * message. It IS interactive: hovering a day names it and its count in the
 * slot below the line, since a mark with no readable value is decoration.
 *
 * Purely presentational; the day labels and values arrive as props.
 */
import { useId, useState } from 'react';
import { formatCompact, formatDay } from './format';

export interface SparklineProps {
  /** `YYYY-MM-DD` per point, oldest first — the x-axis. */
  days: string[];
  /** One value per day. */
  values: number[];
  /** What the values count, for the hover readout and the accessible label. */
  unit: string;
  className?: string;
}

const WIDTH = 120;
const HEIGHT = 32;
const PAD = 2;

export function Sparkline({ days, values, unit, className }: SparklineProps) {
  const [hover, setHover] = useState<number | null>(null);
  const gradientId = useId();
  const n = Math.min(days.length, values.length);
  if (n === 0) return null;

  const max = Math.max(1, ...values.slice(0, n));
  const step = n > 1 ? (WIDTH - PAD * 2) / (n - 1) : 0;
  const x = (i: number) => (n > 1 ? PAD + i * step : WIDTH / 2);
  const y = (v: number) => HEIGHT - PAD - (v / max) * (HEIGHT - PAD * 2);
  const points = values.slice(0, n).map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
  const line = `M${points.join(' L')}`;
  const area = `${line} L${x(n - 1).toFixed(1)},${HEIGHT} L${x(0).toFixed(1)},${HEIGHT} Z`;
  const total = values.slice(0, n).reduce((sum, v) => sum + v, 0);

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * WIDTH;
    const i = n > 1 ? Math.round((px - PAD) / step) : 0;
    setHover(Math.max(0, Math.min(n - 1, i)));
  };

  const readout =
    hover === null
      ? `${formatDay(days[0])} – ${formatDay(days[n - 1])}`
      : `${formatDay(days[hover])} · ${formatCompact(values[hover])} ${unit}`;

  return (
    <div className={className}>
      <svg
        role="img"
        aria-label={`${formatCompact(total)} ${unit}, ${formatDay(days[0])} to ${formatDay(days[n - 1])}`}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        preserveAspectRatio="none"
        className="w-full h-8 block overflow-visible"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.25" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <g className="text-blue-300">
          <path d={area} fill={`url(#${gradientId})`} />
          <path d={line} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
          {hover !== null && (
            <>
              <line x1={x(hover)} x2={x(hover)} y1={0} y2={HEIGHT} stroke="currentColor" strokeOpacity="0.4" strokeWidth="1" vectorEffect="non-scaling-stroke" />
              {/* The hovered mark, ringed in the surface colour so it stays legible over the line. */}
              <circle cx={x(hover)} cy={y(values[hover])} r="3" fill="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" className="stroke-slate-800" />
            </>
          )}
        </g>
      </svg>
      <div className="mt-1 truncate text-xs tabular-nums text-slate-400" aria-live="polite">
        {readout}
      </div>
    </div>
  );
}
