'use client';

import * as React from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { ChunkSetStats, ComparisonReport } from '@/core/types';
import { formatNumber } from '@/lib/utils';

/**
 * Chart palette.
 *
 * Categorical slots are capped at three. The eight-hue reference order only
 * clears the colour-vision-deficiency and normal-vision separation floors for
 * all pairs at three slots in BOTH light and dark; a fourth slot puts two hues
 * on screen that protanopes cannot separate. Comparisons beyond three runs fall
 * back to the table, which is always present, rather than to invented hues.
 */
const SERIES_LIGHT = ['#2a78d6', '#eb6834', '#1baf7a'] as const;
const SERIES_DARK = ['#3987e5', '#d95926', '#199e70'] as const;
export const MAX_CHART_SERIES = SERIES_LIGHT.length;

function useDarkMode(): boolean {
  const [dark, setDark] = React.useState(false);
  React.useEffect(() => {
    const root = document.documentElement;
    const sync = () => setDark(root.classList.contains('dark'));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

function useChartTheme() {
  const dark = useDarkMode();
  return React.useMemo(
    () => ({
      dark,
      series: dark ? [...SERIES_DARK] : [...SERIES_LIGHT],
      grid: dark ? 'rgba(148,163,184,0.16)' : 'rgba(100,116,139,0.16)',
      axis: dark ? '#94a3b8' : '#64748b',
      surface: dark ? '#151a23' : '#ffffff',
      border: dark ? '#2b3442' : '#dde3ea',
      text: dark ? '#e2e8f0' : '#1e293b',
    }),
    [dark],
  );
}

interface TooltipRow {
  name?: string;
  value?: number | string;
  color?: string;
}

function ChartTooltip({
  active,
  payload,
  label,
  suffix,
  theme,
}: {
  active?: boolean;
  payload?: TooltipRow[];
  label?: string | number;
  suffix?: string;
  theme: ReturnType<typeof useChartTheme>;
}) {
  if (!active || !payload || payload.length === 0) return null;
  return (
    <div
      className="rounded-md border px-2 py-1.5 text-[11px] shadow-md"
      style={{ background: theme.surface, borderColor: theme.border, color: theme.text }}
    >
      <div className="mb-0.5 font-medium">{label}</div>
      {payload.map((row, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-sm" style={{ background: row.color }} />
          <span className="text-muted-foreground">{row.name}</span>
          <span className="tabular ml-auto font-medium">
            {typeof row.value === 'number' ? formatNumber(Math.round(row.value * 100) / 100) : row.value}
            {suffix}
          </span>
        </div>
      ))}
    </div>
  );
}

/** Distribution of chunk sizes — one series, so magnitude gets a single hue. */
export function ChunkHistogram({ stats }: { stats: ChunkSetStats }) {
  const theme = useChartTheme();
  const data = stats.histogram.map((b) => ({
    bucket: `${b.bucketStart}–${b.bucketEnd}`,
    count: b.count,
  }));

  if (data.length === 0) {
    return <p className="py-6 text-center text-[11px] text-muted-foreground">No chunks to plot.</p>;
  }

  return (
    <div className="h-48 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 8, bottom: 4, left: 0 }} barCategoryGap="18%">
          <CartesianGrid stroke={theme.grid} vertical={false} />
          <XAxis
            dataKey="bucket"
            tick={{ fontSize: 9, fill: theme.axis }}
            tickLine={false}
            axisLine={{ stroke: theme.grid }}
            interval="preserveStartEnd"
          />
          <YAxis
            tick={{ fontSize: 9, fill: theme.axis }}
            tickLine={false}
            axisLine={false}
            width={28}
            allowDecimals={false}
          />
          <Tooltip
            cursor={{ fill: theme.grid }}
            content={<ChartTooltip theme={theme} suffix=" chunks" />}
          />
          <Bar dataKey="count" name="Chunks" fill={theme.series[0]} radius={[4, 4, 0, 0]} maxBarSize={44} />
        </BarChart>
      </ResponsiveContainer>
      <p className="mt-1 text-center text-[10px] text-muted-foreground">
        Estimated tokens per chunk. Token counts are approximate — see the note on the statistics panel.
      </p>
    </div>
  );
}

/**
 * Grouped bars comparing experiments on each metric. Latency is excluded
 * because it lives on a different scale, and putting it on a second axis is the
 * one thing a comparison chart must never do.
 */
export function ComparisonChart({ report }: { report: ComparisonReport }) {
  const theme = useChartTheme();
  const runs = report.runs.slice(0, MAX_CHART_SERIES);

  const rows = report.rows
    .filter((r) => !r.lowerIsBetter)
    .map((row) => {
      const entry: Record<string, string | number> = { metric: row.label };
      runs.forEach((run) => {
        const value = row.values[run.id];
        if (value !== null && value !== undefined) entry[run.label] = Math.round(value * 1000) / 10;
      });
      return entry;
    })
    .filter((entry) => runs.some((r) => typeof entry[r.label] === 'number'));

  if (rows.length === 0 || runs.length === 0) {
    return <p className="py-6 text-center text-[11px] text-muted-foreground">Nothing comparable to plot yet.</p>;
  }

  return (
    <div className="space-y-1">
      <div className="h-64 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={rows} margin={{ top: 8, right: 8, bottom: 4, left: 0 }} barGap={2} barCategoryGap="22%">
            <CartesianGrid stroke={theme.grid} vertical={false} />
            <XAxis
              dataKey="metric"
              tick={{ fontSize: 9, fill: theme.axis }}
              tickLine={false}
              axisLine={{ stroke: theme.grid }}
              interval={0}
              angle={-12}
              textAnchor="end"
              height={48}
            />
            <YAxis
              domain={[0, 100]}
              tick={{ fontSize: 9, fill: theme.axis }}
              tickLine={false}
              axisLine={false}
              width={32}
              unit="%"
            />
            <Tooltip cursor={{ fill: theme.grid }} content={<ChartTooltip theme={theme} suffix="%" />} />
            <Legend wrapperStyle={{ fontSize: 10, color: theme.axis }} iconType="square" iconSize={8} />
            {runs.map((run, i) => (
              <Bar
                key={run.id}
                dataKey={run.label}
                fill={theme.series[i]}
                radius={[4, 4, 0, 0]}
                maxBarSize={26}
              >
                {rows.map((_, j) => (
                  <Cell key={j} />
                ))}
              </Bar>
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
      {report.runs.length > MAX_CHART_SERIES && (
        <p className="text-center text-[10px] text-warn">
          Showing the first {MAX_CHART_SERIES} runs. Additional runs appear in the table below — beyond three series the
          bar colours stop being reliably distinguishable for colour-blind readers.
        </p>
      )}
    </div>
  );
}
