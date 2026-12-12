// Minimal SVG charts (no chart library). Colours come from CSS variables so light/dark both work.
import type { ReactNode } from 'react';

const W = 320;
const H = 160;
const PAD = { l: 36, r: 10, t: 10, b: 26 };

function scale(v: number, min: number, max: number, a: number, b: number): number {
  if (max === min) return (a + b) / 2;
  return a + ((v - min) / (max - min)) * (b - a);
}

function Frame({ title, children, desc, interactive }: { title: string; children: ReactNode; desc?: string; interactive?: boolean }) {
  return (
    <figure className="chart">
      <figcaption>{title}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role={interactive ? "group" : "img"} aria-label={desc ?? title}>{children}</svg>
    </figure>
  );
}

export function LineChart({ title, points, unit = '', onSelectPoint, pointLabel }: { title: string; points: { label: string; value: number }[]; unit?: string; onSelectPoint?(index: number): void; pointLabel?(index: number): string }) {
  if (!points.length) return <Frame title={title}><text x={W / 2} y={H / 2} textAnchor="middle" className="chart-label">No data yet</text></Frame>;
  const vals = points.map((p) => p.value);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const x = (i: number) => scale(i, 0, Math.max(1, points.length - 1), PAD.l, W - PAD.r);
  const y = (v: number) => scale(v, min, max, H - PAD.b, PAD.t);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  return (
    <Frame title={title} interactive={!!onSelectPoint} desc={`${title}: from ${vals[0]}${unit} to ${vals[vals.length - 1]}${unit}`}>
      <line x1={PAD.l} x2={W - PAD.r} y1={H - PAD.b} y2={H - PAD.b} className="chart-axis" />
      <text x={PAD.l - 4} y={y(max) + 4} textAnchor="end" className="chart-label">{max}{unit}</text>
      {min !== max && <text x={PAD.l - 4} y={y(min) + 4} textAnchor="end" className="chart-label">{min}{unit}</text>}
      <path d={d} className="chart-line" fill="none" />
      {points.map((p, i) => <circle key={i} cx={x(i)} cy={y(p.value)} r={2.5} className="chart-dot"><title>{`${p.label}: ${p.value}${unit}`}</title></circle>)}
      {onSelectPoint && points.map((p, i) => {
        // Full-height tap lanes avoid tiny targets and preserve the nearest move on a dense graph.
        const left = i === 0 ? PAD.l - 8 : (x(i - 1) + x(i)) / 2;
        const right = i === points.length - 1 ? W : (x(i) + x(i + 1)) / 2;
        return <rect key={i} x={left} y={0} width={right - left} height={H - PAD.b + 6}
          role="button" tabIndex={i === 0 ? 0 : -1} aria-label={pointLabel?.(i) ?? p.label} fill="transparent" cursor="pointer"
          onClick={() => onSelectPoint(i)} onKeyDown={(e) => {
            const adjacent = e.key === 'ArrowLeft' ? e.currentTarget.previousElementSibling : e.key === 'ArrowRight' ? e.currentTarget.nextElementSibling : null;
            if (adjacent?.getAttribute('role') === 'button') {
              e.preventDefault();
              (adjacent as SVGRectElement).focus();
            }
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectPoint(i); }
          }} />;
      })}
      <text x={PAD.l} y={H - 6} className="chart-label">{points[0]!.label}</text>
      <text x={W - PAD.r} y={H - 6} textAnchor="end" className="chart-label">{points[points.length - 1]!.label}</text>
    </Frame>
  );
}

export function BarChart({ title, bars, unit = '' }: { title: string; bars: { label: string; value: number }[]; unit?: string }) {
  const max = Math.max(1, ...bars.map((b) => Math.abs(b.value)));
  const rowH = (H - PAD.t - 4) / Math.max(1, bars.length);
  return (
    <Frame title={title}>
      {bars.map((b, i) => {
        const w = scale(Math.abs(b.value), 0, max, 0, W - 190);
        const yy = PAD.t + i * rowH;
        return (
          <g key={b.label}>
            <text x={4} y={yy + rowH * 0.62} className="chart-label" textLength={b.label.length > 23 ? 146 : undefined} lengthAdjust="spacingAndGlyphs">{b.label}</text>
            <rect x={160} y={yy + 3} width={w} height={rowH - 6} rx={3} className={b.value < 0 ? 'chart-bar-neg' : 'chart-bar'} />
            <text x={164 + w} y={yy + rowH * 0.62} className="chart-label">{b.value}{unit}</text>
          </g>
        );
      })}
    </Frame>
  );
}

export function ScatterChart({ title, points, xLabel, yLabel }: { title: string; xLabel: string; yLabel: string; points: { x: number; y: number; tone?: 'warn' | 'bad' | 'ok' }[] }) {
  const maxX = Math.max(1, ...points.map((p) => p.x));
  const maxY = Math.max(1, ...points.map((p) => p.y));
  return (
    <Frame title={title}>
      <line x1={PAD.l} x2={W - PAD.r} y1={H - PAD.b} y2={H - PAD.b} className="chart-axis" />
      <line x1={PAD.l} x2={PAD.l} y1={PAD.t} y2={H - PAD.b} className="chart-axis" />
      {points.map((p, i) => (
        <circle key={i} cx={scale(p.x, 0, maxX, PAD.l, W - PAD.r)} cy={scale(p.y, 0, maxY, H - PAD.b, PAD.t)} r={3.5}
          className={`chart-pt chart-pt-${p.tone ?? 'ok'}`} />
      ))}
      <text x={W - PAD.r} y={H - 6} textAnchor="end" className="chart-label">{xLabel} →</text>
      <text x={4} y={PAD.t + 8} className="chart-label">↑ {yLabel}</text>
    </Frame>
  );
}

export function RadarChart({ title, axes }: { title: string; axes: { label: string; value: number }[] }) {
  // value expected in -2..+1 pawns (Move-15 eval); mapped so lower (worse) is closer to the centre.
  const cx = W / 2;
  const cy = H / 2 + 4;
  const R = H / 2 - 18;
  const n = Math.max(3, axes.length);
  const pt = (i: number, r: number) => [cx + r * Math.sin((2 * Math.PI * i) / n), cy - r * Math.cos((2 * Math.PI * i) / n)] as const;
  const norm = (v: number) => scale(Math.max(-2, Math.min(1, v)), -2, 1, 0.1, 1) * R;
  const poly = axes.map((a, i) => pt(i, norm(a.value)).join(',')).join(' ');
  return (
    <Frame title={title} desc={`${title}: ${axes.map((a) => `${a.label} ${a.value}`).join(', ')}`}>
      {[0.33, 0.66, 1].map((f) => <polygon key={f} points={axes.map((_, i) => pt(i, R * f).join(',')).join(' ')} className="chart-grid" fill="none" />)}
      <polygon points={poly} className="chart-area" />
      {axes.map((a, i) => {
        const [x, y] = pt(i, R + 10);
        return <text key={a.label} x={x} y={y} textAnchor="middle" className="chart-label">{a.label} {a.value > 0 ? '+' : ''}{a.value}</text>;
      })}
    </Frame>
  );
}

export function Gauge({ value, label }: { value: number; label: ReactNode }) {
  const v = Math.max(0, Math.min(100, value));
  const angle = Math.PI * (1 - v / 100);
  const r = 60;
  const x = 80 + r * Math.cos(angle);
  const y = 76 - r * Math.sin(angle);
  return (
    <figure className="gauge">
      <svg viewBox="0 0 160 90" role="img" aria-label={`How ready ${v} out of 100`}>
        <path d="M20,76 A60,60 0 0 1 140,76" className="chart-grid" fill="none" strokeWidth={10} />
        <path d={`M20,76 A60,60 0 0 1 ${x.toFixed(1)},${y.toFixed(1)}`} className="chart-line" fill="none" strokeWidth={10} />
        <text x={80} y={72} textAnchor="middle" className="gauge-value">{v}</text>
      </svg>
      <figcaption>{label}</figcaption>
    </figure>
  );
}

export function Matrix({ title, rows, cols }: { title: string; cols: string[]; rows: { label: string; values: (number | null)[] }[] }) {
  return (
    <figure className="chart">
      <figcaption>{title}</figcaption>
      <table className="matrix">
        <thead><tr><th />{cols.map((c) => <th key={c} scope="col">{c}</th>)}</tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label}><th scope="row">{r.label}</th>
              {r.values.map((v, i) => <td key={i} className={v === null ? 'cell-none' : v >= 75 ? 'cell-good' : v >= 60 ? 'cell-mid' : 'cell-bad'}>{v === null ? '—' : `${v}%`}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
