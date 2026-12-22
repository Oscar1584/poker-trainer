import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { bandPath, BAR_SPAN, linePath, linearScale, niceTicks, spreadIndices, tickLabel } from '../chart';

/** Width of an element in CSS pixels, kept up to date (charts render at real size, so text stays readable). */
function useWidth<T extends HTMLElement>(): [preact.RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth || 600);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const cw = Math.round(entries[0].contentRect.width);
      if (cw > 0) setW(cw);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

const M = { top: 12, right: 12, bottom: 34, left: 46 };

export interface LinePoint {
  y: number;
  lo?: number;
  hi?: number;
  /** x-axis label for this point (only some are drawn). */
  label: string;
  title?: string;
  /** Position on a numeric x-axis (used with `xRange`); otherwise points are evenly spaced. */
  x?: number;
}

/** Line chart over evenly spaced points, with an optional shaded band (lo..hi). */
export function LineChart({
  points,
  yTitle,
  xTitle,
  height = 240,
  bandTitle,
  xRange,
}: {
  points: LinePoint[];
  yTitle: string;
  xTitle?: string;
  height?: number;
  bandTitle?: string;
  /** A fixed numeric x-axis (points need `x`), labelled by `label(x)` at evenly spaced ticks. */
  xRange?: { min: number; max: number; label: (x: number) => string };
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  if (points.length === 0) return <div class="chart empty">No data yet.</div>;
  const ys = points.flatMap((p) => [p.y, p.lo ?? p.y, p.hi ?? p.y]);
  const yAxis = niceTicks(Math.min(...ys), Math.max(...ys), 5);
  const x = xRange ? linearScale([xRange.min, Math.max(xRange.min + 1, xRange.max)], [M.left, width - M.right]) : linearScale([0, Math.max(1, points.length - 1)], [M.left, width - M.right]);
  const y = linearScale([yAxis.min, yAxis.max], [height - M.bottom, M.top]);
  const xs = points.map((p, i) => x(xRange ? (p.x ?? i) : i));
  const hasBand = points.some((p) => p.lo !== undefined && p.hi !== undefined);
  const labelCount = Math.max(2, Math.floor((width - M.left - M.right) / 80));
  const labelIdx = xRange ? [] : spreadIndices(points.length, labelCount);
  const nTicks = Math.min(labelCount, 5);
  const rangeTicks = xRange ? Array.from({ length: nTicks }, (_, i) => xRange.min + ((xRange.max - xRange.min) * i) / (nTicks - 1)) : [];
  const last = points[points.length - 1];
  return (
    <div class="chart" ref={ref}>
      <svg width={width} height={height} role="img" aria-label={`${yTitle}, ${points.length} points, latest ${last.label}: ${last.y.toFixed(2)}`}>
        {yAxis.ticks.map((t) => (
          <g key={t}>
            <line class="grid" x1={M.left} x2={width - M.right} y1={y(t)} y2={y(t)} />
            <text class="tick" x={M.left - 6} y={y(t) + 4} text-anchor="end">
              {tickLabel(t, yAxis.step)}
            </text>
          </g>
        ))}
        {hasBand && (
          <path class="band" d={bandPath(xs, points.map((p) => y(p.hi ?? p.y)), points.map((p) => y(p.lo ?? p.y)))}>
            {bandTitle && <title>{bandTitle}</title>}
          </path>
        )}
        <path class="line" d={linePath(points.map((p, i) => ({ x: xs[i], y: y(p.y) })))} />
        {points.length <= 60 &&
          points.map((p, i) => (
            <circle key={i} class="dot" cx={xs[i]} cy={y(p.y)} r={2.5}>
              {p.title && <title>{p.title}</title>}
            </circle>
          ))}
        {rangeTicks.map((t, i) => (
          <text key={`r${i}`} class="tick" x={x(t)} y={height - M.bottom + 16} text-anchor={i === 0 ? 'start' : i === rangeTicks.length - 1 ? 'end' : 'middle'}>
            {xRange!.label(t)}
          </text>
        ))}
        {labelIdx.map((i) => (
          <text key={i} class="tick" x={xs[i]} y={height - M.bottom + 16} text-anchor={i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle'}>
            {points[i].label}
          </text>
        ))}
        <text class="axis-title" x={12} y={M.top + (height - M.top - M.bottom) / 2} transform={`rotate(-90 12 ${M.top + (height - M.top - M.bottom) / 2})`} text-anchor="middle">
          {yTitle}
        </text>
        {xTitle && (
          <text class="axis-title" x={M.left + (width - M.left - M.right) / 2} y={height - 3} text-anchor="middle">
            {xTitle}
          </text>
        )}
      </svg>
    </div>
  );
}

export interface Bar {
  value: number;
  label: string;
  title?: string;
}

/** Bar chart with an optional straight trend line (intercept + slope * index). */
export function BarChart({
  bars,
  yTitle,
  xTitle,
  trend,
  height = 240,
}: {
  bars: Bar[];
  yTitle: string;
  xTitle?: string;
  trend?: { intercept: number; slope: number } | null;
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  if (bars.length === 0) return <div class="chart empty">No data yet.</div>;
  const vals = bars.map((b) => b.value);
  const trendYs = trend ? [trend.intercept, trend.intercept + trend.slope * (bars.length - 1)] : [];
  const yAxis = niceTicks(Math.min(0, ...vals, ...trendYs), Math.max(...vals, ...trendYs, 0.001), 5);
  const inner = width - M.left - M.right;
  const slot = inner / bars.length;
  const bw = Math.max(2, Math.min(48, slot * 0.7));
  const cx = (i: number) => M.left + slot * (i + 0.5);
  const y = linearScale([yAxis.min, yAxis.max], [height - M.bottom, M.top]);
  const labelIdx = spreadIndices(bars.length, Math.max(2, Math.floor(inner / 70)));
  return (
    <div class="chart" ref={ref}>
      <svg width={width} height={height} role="img" aria-label={`${yTitle}, ${bars.length} bars. ${bars.map(b => b.title ?? b.label).join('; ')}`}>
        {yAxis.ticks.map((t) => (
          <g key={t}>
            <line class={t === 0 ? 'grid zero' : 'grid'} x1={M.left} x2={width - M.right} y1={y(t)} y2={y(t)} />
            <text class="tick" x={M.left - 6} y={y(t) + 4} text-anchor="end">
              {tickLabel(t, yAxis.step)}
            </text>
          </g>
        ))}
        {bars.map((b, i) => {
          const top = y(Math.max(0, b.value));
          const h = Math.abs(y(b.value) - y(0));
          return (
            <rect key={i} class="barr" x={cx(i) - bw / 2} y={top} width={bw} height={Math.max(1, h)} rx={2}>
              <title>{b.title ?? `${b.label}: ${b.value.toFixed(1)}`}</title>
            </rect>
          );
        })}
        {trend && bars.length >= 2 && (
          <line class="trendline" x1={cx(0)} x2={cx(bars.length - 1)} y1={y(trend.intercept)} y2={y(trend.intercept + trend.slope * (bars.length - 1))}>
            <title>Least-squares trend</title>
          </line>
        )}
        {labelIdx.map((i) => (
          <text key={i} class="tick" x={cx(i)} y={height - M.bottom + 16} text-anchor="middle">
            {bars[i].label}
          </text>
        ))}
        <text class="axis-title" x={12} y={M.top + (height - M.top - M.bottom) / 2} transform={`rotate(-90 12 ${M.top + (height - M.top - M.bottom) / 2})`} text-anchor="middle">
          {yTitle}
        </text>
        {xTitle && (
          <text class="axis-title" x={M.left + inner / 2} y={height - 3} text-anchor="middle">
            {xTitle}
          </text>
        )}
      </svg>
    </div>
  );
}

/** Horizontal mini bar for tables (value 0..max). A value above max fills the bar and leaves a gap near its end. */
/** Explains the gap MiniBar draws in a bar that is off the scale (see `barScale`). */
export const BarGapNote = ({ typical }: { typical: string }) => (
  <p class="note">
    A bar with a gap is off the scale: more than {BAR_SPAN} times your typical {typical}.
  </p>
);

export function MiniBar({ value, max }: { value: number; max: number }) {
  const w = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  return (
    <span class="minibar" aria-hidden="true">
      <i class={value > max ? 'over' : ''} style={{ width: `${w * 100}%` }} />
    </span>
  );
}
