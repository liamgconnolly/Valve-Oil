// Shake&Tune's charts, drawn from a result's data in SVG (and a canvas under the heat maps), in the bed soak charts'
// style: spectra with shaper responses, belt spectra with their paired peaks, spectrograms, and the vibrations
// profile's speed and angle charts.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTheme } from '../../lib/theme'
import { useWidth } from './common'
import { t } from '../../i18n'
import { logTicks } from './shaper-math'
import { xScale, yRange } from './chart-scales'

export const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)', 'var(--series-5)', 'var(--series-7)', 'var(--series-8)', 'var(--series-9)']

const LEFT = 52
const RIGHT = 14
const RIGHT_AXIS = 50
const BOTTOM = 24
const TOP = 8

export function niceStep(raw: number) {
  if (!(raw > 0)) return 1
  const p = 10 ** Math.floor(Math.log10(raw))
  const n = raw / p
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * p
}

/** A tick or value: plain for ordinary numbers, scientific for spectra's large powers. */
export function fmtValue(v: number) {
  if (!Number.isFinite(v)) return '—'
  const a = Math.abs(v)
  if (a === 0) return '0'
  if (a >= 1e5 || a < 1e-3) return v.toExponential(1).replace('e+', 'e').replace('-', '−')
  if (a >= 100) return String(Math.round(v)).replace('-', '−')
  return String(Number(v.toFixed(a >= 10 ? 1 : 3))).replace('-', '−')
}

export type LineSeries = {
  name: string
  color: string
  y: number[]
  /** Drawn against the right axis: 0 to 1 when every right-axis value fits (shaper responses), else 0 to their largest */
  right?: boolean
  dash?: boolean
  fill?: boolean
  width?: number
}

export type ChartMark = { x: number; y: number; label: string; color?: string; right?: boolean }

// One empty list for every option left out, so a chart's drawing isn't rebuilt for a new one each render.
const NONE: never[] = []

/** A titled chart with a legend line above it. */
export function ChartFrame({ title, legend, unit, children, aside }: { title: string; legend?: { name: string; color: string; dash?: boolean }[]; unit?: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="mb-1 flex flex-wrap items-baseline gap-x-3">
        <span className="text-[13px] font-semibold">{title}</span>
        {legend && legend.length > 1 && (
          <span className="inline-flex flex-wrap gap-x-3 text-[12px] text-ink-2">
            {legend.map((s) => (
              <span key={s.name} className="whitespace-nowrap">
                <i className="mr-1.5 inline-block h-0.5 w-3 rounded-sm align-middle" style={{ background: s.dash ? `repeating-linear-gradient(90deg, ${s.color} 0 3px, transparent 3px 5px)` : s.color }} />
                {s.name}
              </span>
            ))}
          </span>
        )}
        <span className="flex-1" />
        {aside}
        {unit && <span className="text-[12px] text-ink-3">{unit}</span>}
      </div>
      {children}
    </div>
  )
}

/**
 * Lines over a shared x axis (frequency or speed): one value axis on the left, an optional 0–1 axis on the right,
 * labelled marks, shaded x ranges, and a readout of every line under the pointer. The left axis goes below 0 when a
 * line does (dB); `logX` draws x on a log scale from 5 Hz or its first positive value.
 */
export function LineChart({
  x,
  series,
  marks = NONE,
  bands = NONE,
  vlines = NONE,
  hlines = NONE,
  xLabel,
  xMax,
  height = 220,
  logX = false,
  yMin,
}: {
  x: number[]
  series: LineSeries[]
  marks?: ChartMark[]
  bands?: { from: number; to: number; color: string }[]
  vlines?: { x: number; color: string; label?: string }[]
  hlines?: { y: number; color: string; label?: string }[]
  xLabel: (v: number) => string
  xMax?: number
  height?: number
  logX?: boolean
  /** The lowest y drawn, such as a dB floor; lower values sit on it. */
  yMin?: number
}) {
  const [wrap, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const hasRight = series.some((s) => s.right)
  const plotW = Math.max(100, width - LEFT - (hasRight ? RIGHT_AXIS : RIGHT))
  const plotH = height - TOP - BOTTOM
  const n = x.length
  const xHi = xMax ?? (n ? x[n - 1] : 1)
  // A log axis starts at 5 Hz at least: below that is DC leakage (Klipper's MIN_FREQ).
  const xLo = logX ? Math.max(5, x.find((v) => v > 0) ?? 1) : n ? Math.min(x[0], 0) : 0
  const toX = xScale(xLo, xHi, plotW, logX)
  const sx = (v: number) => LEFT + toX(v)

  // Everything but the crosshair and its readout, built again only when the data or size change, so moving the
  // pointer over the chart redraws only those.
  const body = useMemo(() => {
    const inRange = (i: number) => x[i] <= xHi && x[i] >= xLo
    const left = series.filter((s) => !s.right)
    let [lo, hi] = yRange(
      [...left.flatMap((s) => s.y.filter((_, i) => inRange(i))), ...marks.filter((m) => !m.right).map((m) => m.y), ...hlines.map((h) => h.y)],
      yMin,
    )
    if (!(hi > lo)) hi = lo + 1
    const yStep = niceStep((hi - lo) / 4)
    hi = Math.ceil((hi + (hi - lo) * 0.05) / yStep) * yStep
    lo = Math.floor(lo / yStep) * yStep
    const sy = (v: number) => TOP + plotH - ((Math.max(lo, v) - lo) / (hi - lo)) * plotH
    let rhi = 0
    for (const s of series) if (s.right) for (let i = 0; i < s.y.length; i++) if (inRange(i) && Number.isFinite(s.y[i]) && s.y[i] > rhi) rhi = s.y[i]
    rhi = rhi <= 1.0001 ? 1 : rhi * 1.07
    const sr = (v: number) => TOP + plotH - Math.min(1, Math.max(0, v / rhi)) * plotH
    const xStep = niceStep((xHi - xLo) / Math.max(2, Math.floor(plotW / 60)))
    const xTicks: number[] = logX ? logTicks(xLo, xHi) : []
    if (!logX) for (let v = Math.ceil(xLo / xStep) * xStep; v <= xHi + 1e-9; v += xStep) xTicks.push(Math.round(v * 1000) / 1000)
    const yTicks: number[] = []
    for (let v = lo; v <= hi + 1e-9; v += yStep) yTicks.push(Math.round(v * 1e6) / 1e6)

    const path = (s: LineSeries) => {
      const scale = s.right ? sr : sy
      let d = ''
      let pen = false
      for (let i = 0; i < Math.min(n, s.y.length); i++) {
        if (!inRange(i) || !Number.isFinite(s.y[i])) {
          pen = false
          continue
        }
        d += `${pen ? 'L' : 'M'}${sx(x[i]).toFixed(1)},${scale(s.y[i]).toFixed(1)}`
        pen = true
      }
      return d
    }
    return (
      <>
        {bands.map((b, i) => (
          <rect key={`b${i}`} x={sx(Math.max(xLo, b.from))} width={Math.max(0, sx(Math.min(xHi, b.to)) - sx(Math.max(xLo, b.from)))} y={TOP} height={plotH} fill={b.color} />
        ))}
        {yTicks.map((v) => (
          <g key={`y${v}`}>
            <line x1={LEFT} x2={LEFT + plotW} y1={sy(v)} y2={sy(v)} stroke="var(--line)" />
            <text x={LEFT - 6} y={sy(v) + 4} textAnchor="end" fontSize={11} fill="var(--ink-3)">
              {fmtValue(v)}
            </text>
          </g>
        ))}
        {hasRight &&
          [0, rhi / 2, rhi].map((v) => (
            <text key={`r${v}`} x={LEFT + plotW + 6} y={sr(v) + 4} fontSize={11} fill="var(--ink-3)">
              {fmtValue(v)}
            </text>
          ))}
        <line x1={LEFT} x2={LEFT + plotW} y1={TOP + plotH} y2={TOP + plotH} stroke="var(--line-strong)" />
        {xTicks.map((v) => (
          <text key={`x${v}`} x={sx(v)} y={TOP + plotH + 15} textAnchor="middle" fontSize={11} fill="var(--ink-3)">
            {xLabel(v)}
          </text>
        ))}
        {hlines.map((h, i) => (
          <g key={`h${i}`}>
            <line x1={LEFT} x2={LEFT + plotW} y1={sy(h.y)} y2={sy(h.y)} stroke={h.color} strokeDasharray="4 4" />
            {h.label && (
              <text x={LEFT + plotW - 4} y={sy(h.y) - 4} textAnchor="end" fontSize={10.5} fill={h.color}>
                {h.label}
              </text>
            )}
          </g>
        ))}
        {vlines.map((l, i) =>
          l.x >= xLo && l.x <= xHi ? (
            <g key={`v${i}`}>
              <line x1={sx(l.x)} x2={sx(l.x)} y1={TOP} y2={TOP + plotH} stroke={l.color} strokeDasharray="3 3" />
              {l.label && (
                <text x={sx(l.x) + 4} y={TOP + 11} fontSize={10.5} fill={l.color}>
                  {l.label}
                </text>
              )}
            </g>
          ) : null,
        )}
        {series.map((s) => {
          const d = path(s)
          if (!d) return null
          return (
            <g key={s.name}>
              {s.fill && <path d={`${d}L${sx(Math.min(xHi, x[Math.min(n, s.y.length) - 1])).toFixed(1)},${TOP + plotH}L${sx(Math.max(xLo, x[0])).toFixed(1)},${TOP + plotH}Z`} fill={s.color} fillOpacity={0.12} stroke="none" />}
              <path d={d} fill="none" stroke={s.color} strokeWidth={s.width ?? 1.6} strokeDasharray={s.dash ? '5 3' : undefined} strokeLinejoin="round" />
            </g>
          )
        })}
        {marks.map((m, i) =>
          m.x <= xHi && m.x >= xLo && Number.isFinite(m.y) ? (
            <g key={`m${i}`}>
              <circle cx={sx(m.x)} cy={(m.right ? sr : sy)(m.y)} r={3.5} fill={m.color ?? 'var(--ink)'} stroke="var(--surface)" strokeWidth={1.5} />
              <text x={sx(m.x)} y={(m.right ? sr : sy)(m.y) - 7} textAnchor="middle" fontSize={11} fontWeight={600} fill={m.color ?? 'var(--ink)'}>
                {m.label}
              </text>
            </g>
          ) : null,
        )}
      </>
    )
    // sx follows xLo, xHi, plotW and logX, which are listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [x, series, marks, bands, vlines, hlines, xLabel, xHi, xLo, plotW, plotH, hasRight, n, logX, yMin])

  const nearestIndex = (v: number) => {
    let lo = 0
    let hiI = n - 1
    while (hiI - lo > 1) {
      const mid = (lo + hiI) >> 1
      if (x[mid] <= v) lo = mid
      else hiI = mid
    }
    return Math.abs(x[lo] - v) <= Math.abs(x[hiI] - v) ? lo : hiI
  }
  const hi_ = hover != null && n ? nearestIndex(hover) : null

  return (
    <div ref={wrap} className="relative" style={{ height }}>
      <svg
        width={width}
        height={height}
        className="block"
        onPointerMove={(e) => {
          const r = (e.currentTarget as SVGElement).getBoundingClientRect()
          const px = e.clientX - r.left
          const k = (px - LEFT) / plotW
          setHover(px >= LEFT && px <= LEFT + plotW ? (logX ? xLo * (xHi / xLo) ** k : xLo + k * (xHi - xLo)) : null)
        }}
        onPointerLeave={() => setHover(null)}
      >
        {body}
        {hi_ != null && <line x1={sx(x[hi_])} x2={sx(x[hi_])} y1={TOP} y2={TOP + plotH} stroke="var(--ink-2)" strokeOpacity={0.6} />}
      </svg>
      {hi_ != null && (
        <div
          className="pointer-events-none absolute z-10 rounded-lg bg-surface px-2.5 py-1.5 text-[12px] leading-snug whitespace-nowrap"
          style={{ left: sx(x[hi_]) > width / 2 ? undefined : sx(x[hi_]) + 12, right: sx(x[hi_]) > width / 2 ? width - sx(x[hi_]) + 12 : undefined, top: TOP, boxShadow: 'var(--shadow-overlay)' }}
        >
          <div className="mb-0.5 text-ink-3">{xLabel(x[hi_])}</div>
          {series.map((s) =>
            Number.isFinite(s.y[hi_]) ? (
              <div key={s.name} className="flex items-center gap-1.5">
                <i className="inline-block h-2 w-2 rounded-full" style={{ background: s.color }} />
                <b className="num">{fmtValue(s.y[hi_])}</b>
                <span className="text-ink-3">{s.name}</span>
              </div>
            ) : null,
          )}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- heat maps

// Inferno-like stops, as upstream's matplotlib maps; dark low, bright high.
const STOPS: [number, number, number][] = [
  [0, 0, 4],
  [40, 11, 84],
  [101, 21, 110],
  [159, 42, 99],
  [212, 72, 66],
  [245, 125, 21],
  [250, 193, 39],
  [252, 255, 164],
]

export function heatColor(f: number): [number, number, number] {
  const out: [number, number, number] = [0, 0, 0]
  heatInto(out, 0, f)
  return out
}

/** heatColor's red, green and blue written into `out` at `o`, for filling an image without an array a pixel. */
export function heatInto(out: { [i: number]: number }, o: number, f: number) {
  const v = Math.min(1, Math.max(0, Number.isFinite(f) ? f : 0)) * (STOPS.length - 1)
  const i = Math.min(STOPS.length - 2, Math.floor(v))
  const k = v - i
  const a = STOPS[i]
  const b = STOPS[i + 1]
  out[o] = Math.round(a[0] + (b[0] - a[0]) * k)
  out[o + 1] = Math.round(a[1] + (b[1] - a[1]) * k)
  out[o + 2] = Math.round(a[2] + (b[2] - a[2]) * k)
}

/** Each value's place from 0 to 1 on a log scale over the matrix's positive values, as matplotlib's LogNorm. */
export function logScale(m: number[][], decades = 4): (v: number) => number {
  let max = 0
  for (const row of m) for (const v of row) if (Number.isFinite(v) && v > max) max = v
  if (!(max > 0)) return () => 0
  const top = Math.log10(max)
  const bottom = top - decades
  return (v) => (v > 0 ? Math.min(1, Math.max(0, (Math.log10(v) - bottom) / decades)) : 0)
}

/**
 * A matrix as a heat map: rows up the y axis, columns along x. `rows[r]` and `cols[c]` are the values at row r and
 * column c; they label the axes.
 */
export function Heatmap({
  matrix,
  cols,
  rows,
  xLabel,
  yLabel,
  height = 220,
  xMax,
  yMax,
  log = true,
  overlay,
}: {
  matrix: number[][]
  cols: number[]
  rows: number[]
  xLabel: (v: number) => string
  yLabel: (v: number) => string
  height?: number
  xMax?: number
  yMax?: number
  log?: boolean
  overlay?: (sx: (v: number) => number, sy: (v: number) => number) => ReactNode
}) {
  const [wrap, width] = useWidth<HTMLDivElement>()
  const canvas = useRef<HTMLCanvasElement>(null)
  const plotW = Math.max(100, width - LEFT - RIGHT)
  const plotH = height - TOP - BOTTOM
  // Rows and columns beyond the axis's limit are left out.
  const rowCount = yMax != null ? rows.filter((v) => v <= yMax).length : rows.length
  const colCount = xMax != null ? cols.filter((v) => v <= xMax).length : cols.length
  useEffect(() => {
    const c = canvas.current
    if (!c || !rowCount || !colCount) return
    c.width = colCount
    c.height = rowCount
    const ctx = c.getContext('2d')
    if (!ctx) return
    const scale = log ? logScale(matrix) : linearScale(matrix)
    const img = ctx.createImageData(colCount, rowCount)
    for (let r = 0; r < rowCount; r++) {
      for (let col = 0; col < colCount; col++) {
        // Row 0 at the bottom
        const o = ((rowCount - 1 - r) * colCount + col) * 4
        heatInto(img.data, o, scale(matrix[r]?.[col] ?? NaN))
        img.data[o + 3] = 255
      }
    }
    ctx.putImageData(img, 0, 0)
  }, [matrix, rowCount, colCount, log])
  const x0 = cols[0] ?? 0
  const x1 = cols[colCount - 1] ?? 1
  const y0 = rows[0] ?? 0
  const y1 = rows[rowCount - 1] ?? 1
  const sx = (v: number) => LEFT + ((v - x0) / (x1 - x0 || 1)) * plotW
  const sy = (v: number) => TOP + plotH - ((v - y0) / (y1 - y0 || 1)) * plotH
  const ticks = (lo: number, hi: number, px: number) => {
    const step = niceStep((hi - lo) / Math.max(2, Math.floor(px / 60)))
    const out: number[] = []
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.round(v * 1000) / 1000)
    return out
  }
  return (
    <div ref={wrap} className="relative" style={{ height }}>
      <canvas ref={canvas} className="absolute" style={{ left: LEFT, top: TOP, width: plotW, height: plotH, imageRendering: 'pixelated' }} />
      <svg width={width} height={height} className="absolute inset-0 block">
        {ticks(y0, y1, plotH).map((v) => (
          <text key={`y${v}`} x={LEFT - 6} y={sy(v) + 4} textAnchor="end" fontSize={11} fill="var(--ink-3)">
            {yLabel(v)}
          </text>
        ))}
        {ticks(x0, x1, plotW).map((v) => (
          <text key={`x${v}`} x={sx(v)} y={TOP + plotH + 15} textAnchor="middle" fontSize={11} fill="var(--ink-3)">
            {xLabel(v)}
          </text>
        ))}
        {overlay?.(sx, sy)}
      </svg>
    </div>
  )
}

function linearScale(m: number[][]) {
  let max = 0
  for (const row of m) for (const v of row) if (Number.isFinite(v) && v > max) max = v
  return (v: number) => (max > 0 ? v / max : 0)
}

// ---------------------------------------------------------------- polar

/** Energy by direction on a polar chart, 0° to the right and counterclockwise, with good angle ranges shaded. */
export function PolarEnergy({ angles, energy, good = [], mainAngles = [], size = 240 }: { angles: number[]; energy: number[]; good?: [number, number, number][]; mainAngles?: number[]; size?: number }) {
  const [theme] = useTheme()
  const c = size / 2
  const r = c - 32
  const max = Math.max(...energy.filter(Number.isFinite), 0) * 1.05 || 1
  const pt = (deg: number, v: number) => {
    const a = (deg * Math.PI) / 180
    const d = (Math.max(0, v) / max) * r
    return [c + d * Math.cos(a), c - d * Math.sin(a)]
  }
  const points = angles.map((a, i) => (Number.isFinite(energy[i]) ? pt(a, energy[i]) : null)).filter((p): p is number[] => !!p)
  const sector = (from: number, to: number) => {
    const [ax, ay] = pt(from, max)
    const [bx, by] = pt(to, max)
    const large = (((to - from) % 360) + 360) % 360 > 180 ? 1 : 0
    return `M${c},${c}L${ax},${ay}A${r},${r} 0 ${large} 0 ${bx},${by}Z`
  }
  return (
    <svg width={size} height={size} className="mx-auto block" role="img">
      {[0.25, 0.5, 0.75, 1].map((f) => (
        <circle key={f} cx={c} cy={c} r={r * f} fill="none" stroke="var(--line)" />
      ))}
      {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => {
        const [x, y] = pt(a, max)
        const [lx, ly] = pt(a, max * 1.13)
        return (
          <g key={a}>
            <line x1={c} y1={c} x2={x} y2={y} stroke="var(--line)" />
            <text x={lx} y={ly + 4} textAnchor="middle" fontSize={10.5} fill="var(--ink-3)">
              {a}°
            </text>
          </g>
        )
      })}
      {good.map(([from, to], i) => (
        <path key={`g${i}`} d={sector(from, to)} fill={theme === 'dark' ? 'rgb(27 175 122 / 0.18)' : 'rgb(27 175 122 / 0.14)'} />
      ))}
      {mainAngles.map((a) => {
        const [x, y] = pt(a, max)
        return <line key={`m${a}`} x1={c} y1={c} x2={x} y2={y} stroke="var(--series-2)" strokeDasharray="3 3" />
      })}
      {points.length > 2 && <polygon points={points.map((p) => p.map((v) => v.toFixed(1)).join(',')).join(' ')} fill="var(--series-7)" fillOpacity={0.25} stroke="var(--series-7)" strokeWidth={1.6} />}
    </svg>
  )
}

/**
 * The points of a line worth drawing at `columns` pixel columns: in each column the lowest and highest point, in
 * their order, and the line's first and last. A line drawn through them covers the same pixels as one through every
 * point, since within a column it only runs between those two. `px` gives a point's column; points that aren't finite
 * are left out, as the chart leaves them out.
 */
export function minMaxPoints(n: number, px: (i: number) => number, y: (i: number) => number): number[] {
  const out: number[] = []
  let col = NaN
  let lo = -1
  let hi = -1
  let last = -1
  const flush = () => {
    if (lo < 0) return
    if (lo === hi) out.push(lo)
    else out.push(Math.min(lo, hi), Math.max(lo, hi))
  }
  for (let i = 0; i < n; i++) {
    const v = y(i)
    if (!Number.isFinite(v)) continue
    if (out.length === 0 && lo < 0) out.push(i)
    last = i
    const c = Math.floor(px(i))
    if (c !== col) {
      flush()
      col = c
      lo = hi = i
    } else {
      if (v < y(lo)) lo = i
      if (v > y(hi)) hi = i
    }
  }
  flush()
  if (last >= 0) out.push(last)
  // The first and last may also be a column's lowest or highest.
  return out.filter((v, k) => k === 0 || v > out[k - 1])
}

/** Small time series, such as an axes map move's acceleration on each accelerometer axis. */
export function TraceChart({ t: time, lines, height = 120 }: { t: number[]; lines: { name: string; color: string; y: number[] }[]; height?: number }) {
  const x = useMemo(() => (time.length ? time.map((v) => v - time[0]) : []), [time])
  const [wrap, width] = useWidth<HTMLDivElement>()
  const plotW = Math.max(100, width - LEFT - RIGHT)
  const plotH = height - TOP - BOTTOM
  const drawn = useMemo(() => {
    let lo = 0
    let hi = 0
    for (const l of lines) for (const v of l.y) if (Number.isFinite(v)) (lo = Math.min(lo, v)), (hi = Math.max(hi, v))
    if (hi - lo < 1e-9) (lo -= 1), (hi += 1)
    const xHi = x[x.length - 1] || 1
    const sx = (v: number) => LEFT + (v / xHi) * plotW
    const sy = (v: number) => TOP + plotH - ((v - lo) / (hi - lo)) * plotH
    // A move's thousand samples sit in a chart a few hundred pixels wide; each column needs only its lowest and highest.
    const points = lines.map((l) =>
      minMaxPoints(x.length, (i) => sx(x[i]), (i) => l.y[i])
        .map((i) => `${sx(x[i]).toFixed(1)},${sy(l.y[i]).toFixed(1)}`)
        .join(' '),
    )
    return { lo, hi, xHi, sy, points }
  }, [x, lines, plotW, plotH])
  const { lo, hi, xHi, sy } = drawn
  return (
    <div ref={wrap} style={{ height }}>
      <svg width={width} height={height} className="block">
        <line x1={LEFT} x2={LEFT + plotW} y1={sy(0)} y2={sy(0)} stroke="var(--line-strong)" />
        {[lo, hi].map((v) => (
          <text key={v} x={LEFT - 6} y={sy(v) + 4} textAnchor="end" fontSize={11} fill="var(--ink-3)">
            {fmtValue(v)}
          </text>
        ))}
        <text x={LEFT + plotW} y={TOP + plotH + 15} textAnchor="end" fontSize={11} fill="var(--ink-3)">
          {t('tune.shaketune.seconds', { value: xHi.toFixed(1) })}
        </text>
        {lines.map((l, k) => (
          <polyline key={l.name} points={drawn.points[k]} fill="none" stroke={l.color} strokeWidth={1.3} />
        ))}
      </svg>
    </div>
  )
}
